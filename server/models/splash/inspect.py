"""Ask an installed Splash release what it makes of a model.

Minnow runs this with the release's own Python (`python3 -I -B -c SOURCE ROOT
REQUEST`), so it never needs a system Python and never writes into the runtime.
Every verdict comes from the release: the engine's model-check, vision-check,
device-check and families commands, called through the release's own inspection
helpers. Nothing here matches on repository or file names.

The answer is one JSON object on the last line of stdout. A refusal is an answer
(`supported: false` with the engine's reason), not a failure. Exit status 1 means
the question could not be answered: a network error, a broken runtime.
"""

import contextlib
import io
import json
import os
import re
import sys
import tempfile
from pathlib import Path


def families_report(families, models):
    facts = json.loads(models.run_engine(["families"], "family report"))
    options = families.option_report(facts)
    report = {}
    for family in families.FAMILIES:
        report[family.name] = {
            **options[family.name],
            "draft_repo": family.draft_repo,
            "vision": family.vision,
            "experts": bool(facts[family.name].get("experts")),
            "ple_table": bool(facts[family.name].get("ple_table")),
            "recurrent_state": bool(facts[family.name].get("recurrent_state")),
        }
    return report


def contract(root):
    """What Minnow relies on in this release. A release that no longer has it
    raises here, at install time, and is never activated."""
    from install import families, hub, local, models, upstream
    from server import serve_options

    for owner, names in (
        (local, ("prepare_local_model", "ModelError")),
        (upstream, ("gguf_target", "mlx_target", "select_vision", "with_text_fallback",
                    "draft_files", "_model_check")),
        (hub, ("Repository",)),
        (models, ("run_engine", "EngineRefusal", "VisionError")),
    ):
        for name in names:
            getattr(owner, name)
    release = json.loads((root / "release.json").read_text())
    return {
        "version": release["version"],
        "commit": release.get("commit"),
        "options": sorted(option.flag for option in serve_options.SERVE_OPTIONS),
        "choices": {
            option.flag: list(option.options["choices"])
            for option in serve_options.SERVE_OPTIONS
            if option.options.get("choices")
        },
        "families": families_report(families, models),
    }


def device():
    from install import models

    try:
        models.run_engine(["device-check"], "device check")
    except models.ModelError as error:
        return {"supported": False, "reason": str(error)}
    return {"supported": True, "reason": None}


def local_repository(request):
    from install import hub

    target = Path(request["target"])
    if target.is_dir():
        return hub.Repository.local_directory(target), None
    names = request.get("files") or [target.name]
    paths = {name: target.parent / name for name in names}
    if request.get("mmproj"):
        projector = Path(request["mmproj"])
        paths[projector.name] = projector
    return hub.Repository.local_files(str(target), paths), names


def remote_repository(request):
    from install import hub

    return hub.Repository.resolve(request["repo"], request.get("revision")), request.get(
        "files"
    )


def projector_reader(name):
    """A vision projector named by the caller, as `splash serve --mmproj` takes
    one: read, and refused where it does not fit the family's tower."""
    from install import models, upstream

    def read(repo, family):
        header, precision, kind = upstream.read_projector(repo, name)
        loads, description = upstream.projector_fit(header, precision, kind, family)
        if not loads:
            raise models.VisionError(
                f"{name} ({description}) is not a projector Splash loads for {family.name}"
            )
        return name, header

    return read


def inspect_target(repo, names, mmproj, scratch):
    from install import models, upstream

    if names is None:
        try:
            target = upstream.with_text_fallback(
                lambda text_only: upstream.mlx_target(repo, text_only, fresh(scratch)),
                False,
            )
        except models.VisionError as error:
            # `splash serve` asks for --language-only here. Minnow passes it.
            return upstream.mlx_target(repo, True, fresh(scratch)), str(error)
        return target, target.vision_note
    if not mmproj:
        return upstream.gguf_target(repo, names, fresh(scratch)), None
    try:
        return (
            upstream.gguf_target(
                repo, names, fresh(scratch), projector=projector_reader(mmproj)
            ),
            None,
        )
    except models.VisionError as error:
        # The weights passed. Only images are refused, so the model still serves text.
        return upstream.gguf_target(repo, names, fresh(scratch)), str(error)


def fresh(scratch):
    return Path(tempfile.mkdtemp(dir=scratch))


def inspect(request, scratch):
    from install import families, models, upstream

    local = "target" in request
    repo, names = local_repository(request) if local else remote_repository(request)
    revision = repo.revision
    mmproj = request.get("mmproj")
    mmproj = Path(mmproj).name if mmproj and local else mmproj
    try:
        target, vision_note = inspect_target(repo, names, mmproj, scratch)
    except models.ModelError as error:
        # `kind` names a network or Hub failure; anything else is the engine's
        # or the installer's refusal of this checkpoint.
        if getattr(error, "kind", None):
            raise
        return {"supported": False, "reason": str(error), "revision": revision}
    checked = upstream._model_check(
        target.format, target.vision_format, target.config, target.headers, None
    )
    family = target.family
    report = families_report(families, models)[family.name]
    answer = {
        "supported": True,
        "reason": None,
        "revision": revision,
        "family": family.name,
        "format": target.format,
        "vision": target.vision_format != "none",
        "vision_note": vision_note,
        "weight_bytes": checked.get("weight_bytes"),
        "memory_budget_bytes": checked.get("memory_budget_bytes"),
        "facts": report,
    }
    if request.get("draft"):
        from install import hub

        draft = hub.Repository.local_directory(request["draft"])
        try:
            upstream.draft_files(draft, target)
        except models.ModelError as error:
            answer["draft_refusal"] = str(error)
    return answer


def main():
    root = Path(sys.argv[1])
    request = json.loads(sys.argv[2])
    sys.path.insert(0, str(root))
    if "repo" not in request:
        os.environ["HF_HUB_OFFLINE"] = "1"
    talk = io.StringIO()
    try:
        with contextlib.redirect_stdout(talk):
            operation = request["op"]
            if operation == "contract":
                answer = contract(root)
            elif operation == "device":
                answer = device()
            elif operation == "inspect":
                with tempfile.TemporaryDirectory(prefix="minnow-splash-") as scratch:
                    answer = inspect(request, scratch)
            else:
                raise ValueError(f"unknown operation {operation}")
    except Exception as error:  # noqa: BLE001 - reported to the caller as data
        # A token in a proxy or signed URL must not reach a log.
        message = re.sub(r"https?://\S+", "[remote URL]", str(error))
        if os.environ.get("HF_TOKEN"):
            message = message.replace(os.environ["HF_TOKEN"], "[redacted]")
        print(json.dumps({
            "error": message or type(error).__name__,
            "kind": getattr(error, "kind", None) or type(error).__name__,
        }))
        return 1
    print(json.dumps(answer))
    return 0


sys.exit(main())

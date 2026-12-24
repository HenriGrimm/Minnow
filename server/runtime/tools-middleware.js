import { ACTION_TOOL_HANDLERS } from '../git/action-tools.js';
import { AUTOMATION_TOOL_HANDLERS } from '../scheduler/agent-tools.js';
import { MODEL_TOOL_HANDLERS } from '../models/agent-tools.js';
import { toolFluidEvents, toolFluidRewatch } from '../fluid/tools.js';
import { toolGetDatetime, toolCalculate, parseWaitDuration, formatWaitDuration, waitWithSignal } from '../tools/utility-core.js';
import { withWorktreeMutation, withCoordinatedWorktreeMutations } from '../git/action-run-lock.js';
import { waitForGitIndex } from '../git/index-lock.js';
import { execFile } from 'node:child_process';
import { toolApplyPatch } from '../tools/apply-patch.js';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import '../tools/output-cap-als.js';
import { COMMAND_TIMEOUT_MS, formatProcessOutput, runProcess } from '../process-runner.js';
import { resolveUserCodeNode } from '../lsp/node-runtime.js';
import {
  MAX_READ_FILE_BYTES,
  capTextOutput,
  getOutputCapPolicy,
  parseLineOption,
  renderReadFileWindow,
  resolveOutputCapPolicy,
  resolveOutputSliceFromArgs,
  runWithOutputCapPolicy,
  sliceStreamLines,
} from '../tools/output-cap.js';
import { truncateGitDiff } from '../tools/git-diff-truncate.js';
import {
  createBackgroundRun,
  executeCommandBlocking,
  listKnownActiveRuns,
  readCommandLogSnapshot,
  stopActiveRunsForChat,
  waitForRunOutput,
  watchBackgroundStart,
} from '../terminal-runner.js';
import { toolRunImpeccable } from '../impeccable/run-impeccable.js';
import { toolLoadImpeccableContext } from '../impeccable/load-impeccable-context.js';
import { ensureImpeccableSkillInstalled } from '../impeccable/skill-install.js';
import { toolLoadAestheticsReference } from '../design/load-aesthetics-reference.js';
import { toolLoadSkill } from '../skills/load-skill.js';
import {
  blockPlanModeWrite,
  resolveModeIdFromToolsBody,
  resolvePlanWriteArgs,
} from '../tools/plan-write-guard.js';
import { assessHostKillCommand } from '../tools/host-kill-guard.js';
import { classifyToolCall, decidePermission, normalizeTurnClamp } from '../../src/lib/permissions.mjs';
import { getMinnowHome } from '../config/home.js';
import { ownListeningPorts, shellEnvDirs } from '../security/permission-env.js';
import { runWithNetworkApproval } from '../network/egress.js';
import { assessHostPortBindCommand } from '../tools/host-port-bind-guard.js';
import { assessUnixPipeOnWindows } from '../tools/windows-pipe-guard.js';
import { resolveExecuteShellProfile } from '../terminal/shell-config.js';
import { describeOneShotInterpreter } from '../terminal/one-shot-spawn.js';
import { describeShellProfileRuntime } from '../terminal/shell-profiles.js';
import {
  coerceContentToFileEol,
  detectDominantEol,
  flexibleReplaceAll,
  matchModeLabel,
  resolveInsertLineFromAnchor,
} from '../tools/flexible-match.js';
import {
  toolManageBrain,
} from '../tools/brain-tools.js';
import {
  toolGetSettings,
  toolSearchSettings,
  toolUpdateSettings,
} from '../settings/tools.js';
import {
  toolMinnowDocsList,
  toolMinnowDocsRead,
  toolMinnowDocsSearch,
} from '../tools/minnow-docs-tools.js';
import {
  toolFindSymbol,
  toolReadSymbol,
  toolRepoMap,
  toolWhoCalls,
} from '../tools/code-tools.js';
import { toolMemoryForget, toolMemoryRead, toolMemorySave, toolMemorySearch } from '../tools/memory-tools.js';
import { toolPresentFiles } from '../tools/present-files.js';
import { toolShowVisual } from '../tools/show-visual.js';
import {
  extractWorkspaceDocumentText,
  toolReadDocument,
} from '../tools/read-document.js';
import { decodeTextBuffer } from '../tools/binary-sniff.js';
import { decodeUtf8Strict } from '../../src/lib/text-encoding.mjs';
import { isDocumentFilePath } from '../../src/attachments/document-extensions.mjs';
import { expandGitmojiShortcodes } from '../../src/lib/gitmoji-shortcodes.mjs';
import { resolveRepoCwd, RepoResolveError } from '../git/repo-resolve.js';
import {
  toolCreatePdf,
  toolCreateSpreadsheet,
  toolCreateWordDocument,
} from '../tools/create-document.js';
import {
  toolFetchWebContent,
  toolRagWebContent,
} from '../tools/fetch-web-content.js';
import {
  formatDdgSearchResults,
  searchDdgStructured,
} from '../tools/web-search-ddg.js';
import {
  formatTavilySearchResults,
  searchTavilyStructured,
} from '../tools/web-search-tavily.js';
import {
  formatSearxngSearchResults,
  searchSearxngStructured,
} from '../tools/web-search-searxng.js';
import { appendResultExcerpts } from '../tools/search-enrich.js';
import { loadSearchSettings } from '../tools/search-settings.js';
import { runTavilyMap, runTavilyExtract } from '../tools/tavily-tools.js';
import { unsupportedSearchOptions } from '../tools/tavily-options.js';
import { getFilesystemAccessFromConfig } from '../config/tool-security.js';
import { callMcpTool, getMcpToolHint, isMcpToolName } from '../mcp/registry.js';
import { callPluginTool, isPluginToolName } from '../tools/loader.js';
import { inspectPlugins, pluginManage } from '../plugins/authoring.js';
import {
  buildAddOnlyDiffLines,
  buildCodeChangePayload,
  buildRemoveOnlyDiffLines,
  codeChangeFromDiff,
  countAppendLineStats,
  countLinesInText,
} from '../tools/line-diff-stats.js';
import { codeChangeForGitCommit } from '../tools/git-change-stats.js';
import { attributeCodeChange, joinFolderCodeChanges, withCodeChangeCheckout } from '../tools/code-change-checkout.js';
import {
  captureWorkspaceSnapshot,
  readHeuristicFileSnapshot,
  resolveExecuteCommandCodeChange,
} from '../tools/workspace-change-snapshot.js';
import { runFindFilesSearch, runGrepSearch } from '../tools/grep.js';
import { validateAllowedWorkspaceRoot } from '../chats-workspace/paths.js';
import { getAppRoot } from '../workspace/root.js';
import { moveExclusive } from '../workspace/move-exclusive.js';
import { withFileWriteLocks } from '../workspace/file-write-lock.js';
import { replaceUserFile } from '../workspace/replace-user-file.js';
import { wrapServerToolResult, wrapUntrusted } from '../security/untrusted.js';
import {
  getEffectiveAddedFolders,
  getEffectiveWorkspaceRoot,
  getRequestWorkspaceRoot,
  resolveSafePath,
  runWithToolContext,
  toWorkspacePath,
  workspaceFolderOf,
} from './path-access.js';
import { getAddedFolders, isInsideFolder } from '../workspace/folders.js';
import { mutationRoots } from '../workspace/mutation-roots.js';
import { foldersBeside } from '../workspace/checkout-folders.js';
import {
  toolStartBackgroundCommand,
  toolStopBackgroundCommand,
  toolStopCommand,
} from '../dev-server/manager.js';
import { toolManageDevServers } from '../dev-server/tool-handler.js';
import { resolveChatContext } from '../workspace/chat-cwd.js';
import { guardCdOutsideWorktree as _guardCdRaw } from '../tools/cwd-guard.js';
import { readConfigJson } from '../config/store.js';
import { normalizeToolConfig } from '../config/validators.js';
import { brainWorkspaceKeyFromPath } from '../brain/paths.js';
import { purgeFileFromIndex, getCodeDb } from '../brain/code/schema.js';
import { loadBrainCodeConfig } from '../brain/code/query.js';
import {
  executeAgentBrowserTool,
  isAgentBrowserTool,
} from '../browser-agent-api.js';
import { unlinkSharedDepsBeforeInstall } from '../worktree/dep-symlinks.js';
import { toolGodotControl, toolGodotInspect } from '../godot/tool-handler.js';

const execFileAsync = promisify(execFile);

// ── Helpers ──────────────────────────────────────────────────────────────────

async function isGuardCdEnabled() {
  try {
    const meta = await readConfigJson('config.json');
    const autopilot = meta && typeof meta === 'object' ? /** @type {Record<string, unknown>} */ (meta).autopilot : null;
    if (autopilot && typeof autopilot === 'object') {
      const flag = /** @type {Record<string, unknown>} */ (autopilot).guardCdOutsideWorktree;
      if (typeof flag === 'boolean') return flag;
    }
  } catch {
  }
  return true;
}

const toRelativePath = toWorkspacePath;

/** The folder a path lives in and its path there. Indexes are kept per folder. */
function folderLocation(absPath) {
  const root = workspaceFolderOf(absPath)?.path ?? getEffectiveWorkspaceRoot();
  return { root, rel: path.relative(root, absPath).replace(/\\/g, '/') || '.' };
}

/** Refuse to move or delete a workspace folder itself, or anything holding one. */
function holdsWorkspaceFolder(target) {
  return [getEffectiveWorkspaceRoot(), getRequestWorkspaceRoot(),
    ...getEffectiveAddedFolders().map(folder => folder.path), ...getAddedFolders(getRequestWorkspaceRoot()).map(folder => folder.path),
  ].some(root => isInsideFolder(root, target));
}

async function runGit(args, target) {
  try {
    const cwd = target?.cwd ?? getEffectiveWorkspaceRoot();
    if (args[0] === 'add' || args[0] === 'commit') await waitForGitIndex(cwd);
    const readOnly = args[0] === 'status' || args[0] === 'diff';
    const result = await runProcess('git', readOnly ? ['--no-optional-locks', ...args] : args, { cwd });
    return formatProcessOutput(`${gitRepoLabel(target)}git ${args.join(' ')}`, result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `Error running git: ${message}`;
  }
}

function globToRegExp(globPattern) {
  let re = '^';
  for (let i = 0; i < globPattern.length; i += 1) {
    const ch = globPattern[i];
    if (ch === '*' && globPattern[i + 1] === '*') {
      re += '.*';
      i += 1;
      if (globPattern[i + 1] === '/') {
        i += 1;
      }
    } else if (ch === '*') {
      re += '[^/\\\\]*';
    } else if (ch === '?') {
      re += '[^/\\\\]';
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += '$';
  return new RegExp(re, 'i');
}

// ── Web tools ────────────────────────────────────────────────────────────────

async function readTavilyApiKeyFromConfig() {
  const settings = await loadSearchSettings();
  return settings.tavilyApiKey;
}

function wantsDeepRead(args) {
  return args?.deep_read === true || args?.deep_read === 'true';
}

/**
 * @param {string} query
 * @param {{ results: import('../tools/search-result.js').SearchResult[]; error?: string }} outcome
 * @param {(query: string, results: import('../tools/search-result.js').SearchResult[]) => string} format
 * @param {Record<string, unknown>} args
 * @returns {Promise<string>}
 */
async function finishWebSearch(query, outcome, format, args) {
  if (outcome.error) {
    return outcome.error;
  }
  const formatted = format(query, outcome.results);
  if (!wantsDeepRead(args)) {
    return formatted;
  }
  return appendResultExcerpts(query, outcome.results, formatted);
}

async function toolWebSearchDdg(args) {
  const query = args?.query;
  if (!query || typeof query !== 'string') {
    return 'Error: query is required';
  }

  const outcome = await searchDdgStructured(query);
  return finishWebSearch(query, outcome, formatDdgSearchResults, args);
}

async function toolWebSearchTavily(args, options) {
  const query = args?.query;
  if (!query || typeof query !== 'string') {
    return 'Error: query is required';
  }

  const settings = await loadSearchSettings();
  const apiKey = settings.tavilyApiKey;
  if (!apiKey) {
    return 'Error: Tavily API key not configured. Add one in Settings → Extensions → Web search.';
  }

  const outcome = await searchTavilyStructured(query, apiKey, settings.resultCount, args, options?.abortSignal);
  return finishWebSearch(query, outcome, formatTavilySearchResults, args);
}

async function toolWebSearchSearxng(args) {
  const query = args?.query;
  if (!query || typeof query !== 'string') {
    return 'Error: query is required';
  }

  const settings = await loadSearchSettings();
  const outcome = await searchSearxngStructured(query, settings.searxngUrl);
  return finishWebSearch(query, outcome, formatSearxngSearchResults, args);
}

// ── File tools ───────────────────────────────────────────────────────────────

async function toolListDirectory(args) {
  const dirPath = resolveSafePath(args?.path ?? '.');
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  const lines = entries
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((ent) => `${ent.isDirectory() ? '[dir]' : '[file]'} ${ent.name}`);
  return lines.length ? lines.join('\n') : '(empty directory)';
}

function formatMb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(0)}MB`;
}

/**
 * @param {string} filePath
 * @param {unknown} requestedPath
 */
function shouldExtractAsDocument(filePath, requestedPath) {
  const requested = typeof requestedPath === 'string' ? requestedPath : '';
  return isDocumentFilePath(requested) || isDocumentFilePath(filePath);
}

/** Most outline rows a too-large read_file shows before summarizing the rest. */
const READ_FILE_OUTLINE_MAX_ROWS = 80;

/**
 * Symbol outline for a file from the code index, or '' when the index is off,
 * has no symbols for it, or was built from different content (stale line
 * numbers are worse than none).
 *
 * @param {string} absPath
 * @param {string} text
 */
async function indexedFileOutline(absPath, text) {
  try {
    const code = await loadBrainCodeConfig();
    if (!code.enabled) return '';
    const { root, rel: file } = folderLocation(absPath);
    const repo = brainWorkspaceKeyFromPath(root) || 'workspace';
    const db = getCodeDb(repo);
    const indexed = db
      .prepare('SELECT sha256 FROM file_hashes WHERE repo = ? AND file = ?')
      .get(repo, file);
    if (!indexed || indexed.sha256 !== createHash('sha256').update(text, 'utf8').digest('hex')) {
      return '';
    }
    const rows = db
      .prepare(
        'SELECT kind, name, line_start, line_end, signature FROM symbols WHERE repo = ? AND file = ? ORDER BY line_start',
      )
      .all(repo, file);
    if (rows.length === 0) return '';
    const shown = rows.slice(0, READ_FILE_OUTLINE_MAX_ROWS).map((row) => {
      const label = row.signature || `${row.kind} ${row.name}`;
      return `  ${row.line_start}-${row.line_end}  ${label}`;
    });
    if (rows.length > shown.length) {
      shown.push(`  … ${rows.length - shown.length} more symbols (find_symbol to search them)`);
    }
    return shown.join('\n');
  } catch {
    // An outline is a convenience; it must never fail the read.
    return '';
  }
}

async function toolReadFile(args) {
  const filePath = resolveSafePath(args?.path);
  let stat;
  try { stat = await fs.stat(filePath); }
  catch (error) {
    const folder = workspaceFolderOf(filePath);
    if (error.code !== 'ENOENT' || !folder) throw error;
    const parent = path.dirname(filePath);
    const relative = folder.isMain ? path.relative(folder.path, parent) : toRelativePath(parent);
    const hint = relative && relative.length <= 500 && (await fs.stat(parent).catch(() => null))?.isDirectory() ? relative : '.';
    const similar = await similarWorkspacePaths(filePath);
    if (similar.length) return `Error: ENOENT: file not found. Did you mean: ${similar.join(', ')}?`;
    return `Error: ENOENT: file not found. Check the path with list_directory in ${JSON.stringify(hint)}.`;
  }
  if (!stat.isFile()) {
    return `Error: "${args.path}" is not a file`;
  }
  const rel = toRelativePath(filePath);

  if (shouldExtractAsDocument(filePath, args?.path)) {
    return toolReadDocument({ path: args.path });
  }

  const offset = parseLineOption(args?.offset, 'offset');
  if (offset.error) return offset.error;
  const limit = parseLineOption(args?.limit, 'limit');
  if (limit.error) return limit.error;

  if (stat.size > MAX_READ_FILE_BYTES) {
    return `Error: file is ${formatMb(stat.size)} (limit ${formatMb(MAX_READ_FILE_BYTES)}). Use grep to search it.`;
  }
  const buffer = await fs.readFile(filePath);
  const decoded = decodeTextBuffer(buffer);
  if (!decoded) {
    return (
      `Error: "${rel}" looks like a binary file and cannot be read as text. ` +
      `Use read_document for PDF, Excel, Word, and other office files.`
    );
  }
  const perCallChars = Number(args?.max_output_chars);
  const windowOptions = { relPath: rel, offset: offset.value, limit: limit.value,
    ...(Number.isFinite(perCallChars) && perCallChars > 0 ? { maxChars: perCallChars } : {}) };
  let rendered = renderReadFileWindow(decoded.text, windowOptions);
  if (rendered.truncated && offset.value == null && limit.value == null) {
    const outline = await indexedFileOutline(filePath, decoded.text);
    if (outline) rendered = renderReadFileWindow(decoded.text, { ...windowOptions, outline });
  }
  return decoded.note ? `[${decoded.note}]\n${rendered.text}` : rendered.text;
}

/**
 * Up to five workspace files with the missing file's name, so a wrong
 * directory costs one retry instead of a list_directory walk. Ignored and
 * generated paths are skipped (ripgrep honours .gitignore).
 * @param {string} filePath
 * @returns {Promise<string[]>}
 */
async function similarWorkspacePaths(filePath) {
  const base = path.basename(filePath);
  if (!base || /[*?[\]{}]/.test(base)) return [];
  try {
    const out = await runFindFilesSearch({ pattern: `**/${base}`, path: '.' }, {
      resolveSafePath, toRelativePath, getWorkspaceRoot: getEffectiveWorkspaceRoot, getAddedFolders: getEffectiveAddedFolders,
    }, { maxResults: 5 });
    if (typeof out !== 'string' || out.startsWith('Error')) return [];
    return out.split('\n').map(line => line.trim())
      .filter(line => line && !line.startsWith('[') && path.basename(line) === base).slice(0, 5);
  } catch { return []; }
}

async function readUtf8OrEmpty(filePath) {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
    if (code === 'ENOENT') return '';
    throw err;
  }
}

/**
 * A file's text for a tool that writes it back. Anything that is not UTF-8
 * comes back as `refusal` instead: rewriting it as UTF-8 would turn each byte
 * the decoder could not read into U+FFFD.
 *
 * @param {string} filePath
 * @param {{ missingOk?: boolean }} [options] treat a missing file as empty
 * @returns {Promise<{ text: string, refusal?: undefined } | { refusal: string }>}
 */
async function readTextForEdit(filePath, { missingOk = false } = {}) {
  let bytes;
  try {
    bytes = await fs.readFile(filePath);
  } catch (err) {
    if (missingOk && err?.code === 'ENOENT') return { text: '', missing: true };
    throw err;
  }
  const decoded = decodeUtf8Strict(bytes);
  if (decoded.ok) return { text: decoded.text };
  const next = decoded.encoding === 'binary'
    ? 'Text tools cannot edit binary files.'
    : "To change it, use execute_command with a command that keeps the file's encoding, or convert it to UTF-8 first if the user agrees.";
  return {
    refusal:
      `Error: "${toRelativePath(filePath)}" is ${decoded.label}, not UTF-8. This tool writes UTF-8, ` +
      `which would replace every non-UTF-8 character with U+FFFD and damage the file, so nothing was written. ${next}`,
  };
}

const MAX_DIFF_STAT_BYTES = 5 * 1024 * 1024;

async function statSizeOrNull(filePath) {
  try {
    return (await fs.stat(filePath)).size;
  } catch {
    return null;
  }
}

function isDiffableSize(size) {
  return size === null || size <= MAX_DIFF_STAT_BYTES;
}

function withCodeChange(message, codeChange, status) {
  if (codeChange && (codeChange.additions > 0 || codeChange.deletions > 0)) {
    // added/deleted lets the chat drop a file it created and removed again.
    return { result: message, codeChange: status ? { ...codeChange, status } : codeChange };
  }
  return message;
}

function purgeBrainCodeIndexAfterDelete(absPath, isDirectory) {
  try {
    const { root, rel: normalized } = folderLocation(absPath);
    const repo = brainWorkspaceKeyFromPath(root) || 'workspace';
    const db = getCodeDb(repo);
    if (isDirectory) {
      const base = normalized.replace(/\/$/, '');
      const rows = db
        .prepare(
          `SELECT file FROM file_hashes WHERE repo = ? AND (file = ? OR file LIKE ?)`,
        )
        .all(repo, base, `${base}/%`);
      for (const row of rows) {
        purgeFileFromIndex(db, repo, String(row.file));
      }
    } else {
      purgeFileFromIndex(db, repo, normalized);
    }
  } catch {
  }
}

/**
 * @param {string} content
 * @param {number} startLine
 * @param {number} endLine
 */
function renderNumberedLineRange(content, startLine, endLine, relPath) {
  return renderReadFileWindow(content, {
    relPath,
    offset: startLine,
    limit: endLine - startLine + 1,
  }).text;
}

async function toolReadFileRange(args) {
  const filePath = resolveSafePath(args?.path);
  const startLine = Number(args?.start_line);
  const endLine = Number(args?.end_line);
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine) {
    return 'Error: start_line and end_line must be valid integers (1-based, start <= end)';
  }

  if (shouldExtractAsDocument(filePath, args?.path)) {
    const extracted = await extractWorkspaceDocumentText(args.path);
    if (typeof extracted === 'string') {
      return extracted;
    }
    const numbered = renderNumberedLineRange(extracted.text, startLine, endLine, extracted.filename);
    return wrapUntrusted(numbered, {
      source: `document:${path.basename(extracted.filename)}`,
    });
  }

  const stat = await fs.stat(filePath);
  if (stat.size > MAX_READ_FILE_BYTES) {
    return `Error: file is ${formatMb(stat.size)} (limit ${formatMb(MAX_READ_FILE_BYTES)}). Use grep to locate specific content instead.`;
  }
  const buffer = await fs.readFile(filePath);
  const rel = toRelativePath(filePath);
  const decoded = decodeTextBuffer(buffer);
  if (!decoded) {
    return (
      `Error: "${rel}" looks like a binary file and cannot be read as text. ` +
      `Use read_document for PDF, Excel, Word, and other office files.`
    );
  }
  const numbered = renderNumberedLineRange(decoded.text, startLine, endLine, rel);
  return decoded.note ? `[${decoded.note}]\n${numbered}` : numbered;
}

function lockTextWrite(handler) {
  return args => {
    const filePath = resolveSafePath(args?.path, { write: true });
    return withFileWriteLocks([filePath], () => handler(args, filePath));
  };
}

async function toolSaveFile(args, filePath) {
  if (args?.content === undefined) {
    return 'Error: content is required';
  }
  const rel = toRelativePath(filePath);
  const nextContent = String(args.content);
  const createOnly = args?.create_only === true;
  const existing = createOnly ? { text: '', missing: true } : await readTextForEdit(filePath, { missingOk: true });
  if (existing.refusal) return existing.refusal;
  const before = existing.text;
  let preserveBom = false;
  if (args?.expected_revision !== undefined) {
    const expected = String(args.expected_revision);
    if (!/^[0-9a-f]{64}$/.test(expected)) return 'Error: invalid expected_revision';
    const normalized = before.replace(/\r\n?/g, '\n');
    const revision = (text) => createHash('sha256').update(text).digest('hex');
    if (revision(normalized) !== expected) {
      // Response.text() hides a leading UTF-8 BOM from the editor; keep it on disk.
      preserveBom = normalized.startsWith('\ufeff') && revision(normalized.slice(1)) === expected;
      if (!preserveBom) return 'Error: FILE_VERSION_CONFLICT: file changed on disk';
    }
  }
  const { content: normalizedContent, converted, eol } = coerceContentToFileEol(
    preserveBom ? `\ufeff${nextContent}` : nextContent,
    before,
  );
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  try {
    if (createOnly) await fs.writeFile(filePath, normalizedContent, { encoding: 'utf8', flag: 'wx' });
    else await replaceUserFile(filePath, normalizedContent);
  } catch (err) {
    if (createOnly && err?.code === 'EEXIST') return `Error: "${rel}" already exists. Choose a different name.`;
    throw err;
  }
  const eolNote =
    converted && eol ? `, preserved ${eol === '\r\n' ? 'CRLF' : 'LF'} line endings` : '';
  const overwriteNote = before
    ? `, overwrote ${countLinesInText(before)} existing line(s)`
    : '';
  const message = `Saved ${rel} (${normalizedContent.length} bytes${eolNote}${overwriteNote})`;
  return withCodeChange(message, codeChangeFromDiff(before, normalizedContent, rel), existing.missing ? 'added' : 'modified');
}

async function toolAppendFile(args, filePath) {
  if (args?.content === undefined) {
    return 'Error: content is required';
  }
  const rel = toRelativePath(filePath);
  const content = String(args.content);
  const appendStats = countAppendLineStats(content);
  const { lines, truncated } = buildAddOnlyDiffLines(content);
  const existing = await readTextForEdit(filePath, { missingOk: true });
  if (existing.refusal) return existing.refusal;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const { content: normalizedContent, converted, eol } = coerceContentToFileEol(
    content,
    existing.text,
  );
  await fs.appendFile(filePath, normalizedContent, 'utf8');
  const eolNote =
    converted && eol ? ` (preserved ${eol === '\r\n' ? 'CRLF' : 'LF'} line endings)` : '';
  const message = `Appended to ${rel}${eolNote}`;
  return withCodeChange(
    message,
    buildCodeChangePayload({
      ...appendStats,
      path: rel,
      source: 'file-tool',
      diffLines: lines,
      diffTruncated: truncated,
    }),
    existing.missing ? 'added' : 'modified',
  );
}

async function toolInsertAtLine(args, filePath) {
  if (args?.content === undefined) {
    return 'Error: content is required';
  }

  const afterText =
    args?.after_text !== undefined && args?.after_text !== null
      ? String(args.after_text)
      : undefined;
  const beforeText =
    args?.before_text !== undefined && args?.before_text !== null
      ? String(args.before_text)
      : undefined;
  const hasLineNumber = args?.line_number !== undefined && args?.line_number !== null;
  const lineNumber = hasLineNumber ? Number(args.line_number) : undefined;

  if (!afterText && !beforeText && !hasLineNumber) {
    return 'Error: provide line_number, after_text, or before_text';
  }
  if (hasLineNumber && (!Number.isInteger(lineNumber) || lineNumber < 1)) {
    return 'Error: line_number must be a positive integer (1-based)';
  }

  const rel = toRelativePath(filePath);
  let content = String(args.content);
  content = content.replace(/\r?\n$/, '');
  const insertStats = countAppendLineStats(content);
  const { lines: diffLines, truncated } = buildAddOnlyDiffLines(content);
  const read = await readTextForEdit(filePath);
  if (read.refusal) return read.refusal;
  const existing = read.text;
  const eol = detectDominantEol(existing);
  const lines = existing.split(/\r?\n/);
  const insertLines = content.split(/\r?\n/);

  let index;
  let locationLabel;
  if (afterText !== undefined) {
    const resolved = resolveInsertLineFromAnchor(existing, afterText, 'after');
    if ('error' in resolved) return `Error: ${resolved.error}`;
    index = resolved.lineIndex;
    locationLabel = `after "${afterText}"`;
  } else if (beforeText !== undefined) {
    const resolved = resolveInsertLineFromAnchor(existing, beforeText, 'before');
    if ('error' in resolved) return `Error: ${resolved.error}`;
    index = resolved.lineIndex;
    locationLabel = `before "${beforeText}"`;
  } else {
    index = Math.min(lineNumber - 1, lines.length);
    locationLabel = `line ${lineNumber}`;
  }

  lines.splice(index, 0, ...insertLines);
  await replaceUserFile(filePath, lines.join(eol));
  const message = `Inserted ${insertLines.length} line(s) at ${locationLabel} in ${rel}`;
  return withCodeChange(
    message,
    buildCodeChangePayload({
      ...insertStats,
      path: rel,
      source: 'file-tool',
      diffLines,
      diffTruncated: truncated,
    }),
    'modified',
  );
}

/**
 * Text with every line's read_file prefix (`12: `) removed, or null when any
 * non-empty line lacks one — then the numbers are real content, not prefixes.
 *
 * @param {string} text
 * @returns {string | null}
 */
function stripReadLineNumbers(text) {
  const lines = text.split(/\r?\n/);
  const prefix = /^\d+: /;
  if (!lines.some((line) => prefix.test(line))) return null;
  if (!lines.every((line) => line === '' || prefix.test(line))) return null;
  return lines.map((line) => line.replace(prefix, '')).join('\n');
}

async function toolReplaceTextInFile(args, filePath) {
  const search = args?.search;
  // Direct tool clients historically omitted replace to delete a match.
  const replace = args?.replace === undefined ? '' : args.replace;
  if (typeof replace !== 'string') return 'Error: replace must be a string';
  if (typeof search !== 'string' || search.length === 0) return 'Error: search must be a non-empty string';
  const rel = toRelativePath(filePath);
  const read = await readTextForEdit(filePath);
  if (read.refusal) return read.refusal;
  const content = read.text;
  let result = flexibleReplaceAll(content, String(search), String(replace));
  if (result.count === 0) {
    // read_file numbers its lines (`12: code`); a model that copies the prefix
    // into search would otherwise never match.
    const unnumbered = stripReadLineNumbers(String(search));
    if (unnumbered !== null) {
      const retry = flexibleReplaceAll(content, unnumbered, stripReadLineNumbers(String(replace)) ?? String(replace));
      if (retry.count > 0) result = retry;
    }
  }
  if (result.count === 0) {
    const hint = result.hint ?? 'No occurrences of search text';
    return `Error: ${hint} in ${rel}. No changes written.`;
  }
  if (args?.expected_count !== undefined && args?.expected_count !== null) {
    const expected = Number(args.expected_count);
    if (Number.isInteger(expected) && expected >= 0 && result.count !== expected) {
      return `Error: expected ${expected} occurrence(s) but found ${result.count} in ${rel}. No changes written — refine the search text or set expected_count=${result.count}.`;
    }
  }
  const after = result.output;
  await replaceUserFile(filePath, after);
  const modeSuffix = matchModeLabel(result.mode);
  const message = modeSuffix
    ? `Replaced ${result.count} occurrence(s) in ${rel} (${modeSuffix})`
    : `Replaced ${result.count} occurrence(s) in ${rel}`;
  return withCodeChange(message, codeChangeFromDiff(content, after, rel));
}

async function toolSearchInFile(args) {
  const pattern = args?.pattern;
  if (!pattern || typeof pattern !== 'string') {
    return 'Error: pattern is required';
  }
  return runGrepSearch(
    { pattern, path: args?.path, output_mode: 'content' },
    {
      resolveSafePath,
      toRelativePath,
      getWorkspaceRoot: getEffectiveWorkspaceRoot, getAddedFolders: getEffectiveAddedFolders,
    },
  );
}

async function toolGrep(args) {
  return runGrepSearch(args, {
    resolveSafePath,
    toRelativePath,
    getWorkspaceRoot: getEffectiveWorkspaceRoot, getAddedFolders: getEffectiveAddedFolders,
  });
}

async function toolMakeDirectory(args) {
  const dirPath = resolveSafePath(args?.path, { write: true });
  await fs.mkdir(dirPath, { recursive: true });
  return `Created directory ${toRelativePath(dirPath)}`;
}

async function toolMoveFile(args) {
  const source = resolveSafePath(args?.source);
  if (holdsWorkspaceFolder(source)) return 'Error: Cannot move a workspace folder or a directory containing one.';
  const destination = resolveSafePath(args?.destination, { write: true });
  const destRel = toRelativePath(destination);

  const srcSize = await statSizeOrNull(source);
  const destSize = await statSizeOrNull(destination);
  const canDiff = isDiffableSize(srcSize) && isDiffableSize(destSize);

  let destBefore = '';
  let sourceContent = '';
  if (canDiff) {
    destBefore = await readUtf8OrEmpty(destination);
    try {
      const srcStat = await fs.stat(source);
      if (srcStat.isFile()) {
        sourceContent = await fs.readFile(source, 'utf8');
      }
    } catch {
    }
  }

  const finish = () => {
    const message = `Moved ${toRelativePath(source)} -> ${destRel}`;
    return canDiff
      ? withCodeChange(message, codeChangeFromDiff(destBefore, sourceContent, destRel))
      : message;
  };

  await fs.mkdir(path.dirname(destination), { recursive: true });
  try {
    if (args?.no_replace === true) await moveExclusive(source, destination);
    else await fs.rename(source, destination);
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
    if (code === 'EXDEV' && args?.no_replace !== true) {
      try {
        await fs.cp(source, destination, { recursive: true, force: true });
        await fs.rm(source, { recursive: true, force: true });
      } catch (copyErr) {
        const msg = copyErr instanceof Error ? copyErr.message : String(copyErr);
        return `Error: cross-device move failed (${msg})`;
      }
      return finish();
    }
    if (code === 'EBUSY' || code === 'EPERM') {
      const hint =
        code === 'EBUSY'
          ? 'File is in use — close other apps using it, then try again.'
          : 'Permission denied — check file permissions or close apps using this file.';
      return `Error: ${hint}`;
    }
    throw err;
  }
  return finish();
}

async function toolCopyFile(args) {
  const source = resolveSafePath(args?.source);
  const destination = resolveSafePath(args?.destination, { write: true });
  const stat = await fs.stat(source);
  if (!stat.isFile()) {
    return `Error: source "${args.source}" is not a file (use move for directories)`;
  }
  const destRel = toRelativePath(destination);
  const destSize = await statSizeOrNull(destination);
  const canDiff = isDiffableSize(stat.size) && isDiffableSize(destSize);
  const destBefore = canDiff ? await readUtf8OrEmpty(destination) : '';
  const sourceContent = canDiff ? await fs.readFile(source, 'utf8') : '';
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.copyFile(source, destination, args?.no_replace === true ? fs.constants.COPYFILE_EXCL : 0);
  const message = `Copied ${toRelativePath(source)} -> ${destRel}`;
  return canDiff
    ? withCodeChange(message, codeChangeFromDiff(destBefore, sourceContent, destRel))
    : message;
}

const IMPORT_WORKSPACE_FILE_MAX_BYTES = 10 * 1024 * 1024;

async function toolImportWorkspaceFile(args) {
  const filePath = resolveSafePath(args?.path, { write: true });
  const kind = String(args?.kind ?? 'file').toLowerCase();
  if (kind === 'dir' || kind === 'directory') {
    await fs.mkdir(filePath, { recursive: true });
    return `Imported directory ${toRelativePath(filePath)}`;
  }
  if (args?.content === undefined || args?.content === null) {
    return 'Error: content (base64 file bytes) is required';
  }
  let buffer;
  try {
    buffer = Buffer.from(String(args.content), 'base64');
  } catch {
    return 'Error: content is not valid base64';
  }
  if (buffer.length > IMPORT_WORKSPACE_FILE_MAX_BYTES) {
    return `Error: file exceeds ${IMPORT_WORKSPACE_FILE_MAX_BYTES / (1024 * 1024)}MB limit`;
  }
  const rel = toRelativePath(filePath);
  const before = await readUtf8OrEmpty(filePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await replaceUserFile(filePath, buffer);
  const message = `Imported ${rel} (${buffer.length} bytes)`;
  const afterText = buffer.toString('utf8');
  return withCodeChange(message, codeChangeFromDiff(before, afterText, rel));
}

async function toolDeletePath(args) {
  const target = resolveSafePath(args?.path, { write: true });
  const rel = toRelativePath(target);
  const stat = await fs.stat(target);
  if (stat.isDirectory()) {
    if (holdsWorkspaceFolder(target)) {
      return 'Error: Cannot delete the workspace root or a directory containing it.';
    }
    await fs.rm(target, { recursive: true, force: true });
    purgeBrainCodeIndexAfterDelete(target, true);
    return `Deleted ${rel}`;
  }
  if (stat.size > MAX_DIFF_STAT_BYTES) {
    await fs.unlink(target);
    purgeBrainCodeIndexAfterDelete(target, false);
    return `Deleted ${rel}`;
  }
  const content = await fs.readFile(target, 'utf8');
  const deletions = countLinesInText(content);
  const { lines, truncated } = buildRemoveOnlyDiffLines(content);
  await fs.unlink(target);
  purgeBrainCodeIndexAfterDelete(target, false);
  const message = `Deleted ${rel}`;
  if (deletions === 0) return message;
  return withCodeChange(
    message,
    buildCodeChangePayload({
      additions: 0,
      deletions,
      path: rel,
      source: 'file-tool',
      diffLines: lines,
      diffTruncated: truncated,
    }),
    'deleted',
  );
}

async function toolFindFiles(args) {
  const pattern = args?.pattern;
  if (!pattern || typeof pattern !== 'string') {
    return 'Error: pattern is required';
  }

  return runFindFilesSearch(args, {
    resolveSafePath,
    toRelativePath,
    getWorkspaceRoot: getEffectiveWorkspaceRoot, getAddedFolders: getEffectiveAddedFolders,
  });
}

async function toolGetFileMetadata(args) {
  const target = resolveSafePath(args?.path);
  const stat = await fs.stat(target);
  const lines = [
    `path: ${toRelativePath(target)}`,
    `type: ${stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other'}`,
    `size: ${stat.size} bytes`,
    `modified: ${stat.mtime.toISOString()}`,
    `created: ${stat.birthtime.toISOString()}`,
  ];
  if (stat.isFile() && stat.size > 0) {
    try {
      const sampleBytes = Math.min(stat.size, 64 * 1024);
      const handle = await fs.open(target, 'r');
      let sample;
      try {
        const buffer = Buffer.alloc(sampleBytes);
        await handle.read(buffer, 0, sampleBytes, 0);
        sample = buffer.toString('utf8');
      } finally {
        await handle.close();
      }
      const crlf = (sample.match(/\r\n/g) || []).length;
      const lf = (sample.match(/(?<!\r)\n/g) || []).length;
      if (crlf === 0 && lf === 0) {
        lines.push('line_ending: none');
      } else if (crlf > 0 && lf === 0) {
        lines.push('line_ending: CRLF');
      } else if (lf > 0 && crlf === 0) {
        lines.push('line_ending: LF');
      } else {
        lines.push('line_ending: mixed');
      }
    } catch {
    }
  }
  return lines.join('\n');
}

// ── Git tools ────────────────────────────────────────────────────────────────

/** `[backend] ` when a call ran in a child repo of a multi-repo workspace. */
function gitRepoLabel(target) {
  return target?.repo && !target.repo.isRoot ? `[${target.repo.id}] ` : '';
}

/**
 * The repo a git tool runs in: its `repo` argument, else the repo containing
 * `pathHint`, else the workspace's only (or root) repo. Ambiguity in a
 * multi-repo workspace comes back as a tool error, not a throw.
 * @returns {Promise<{ cwd: string, repo: object | null, relPath?: string } | { error: string }>}
 */
async function resolveGitTarget(args, pathHint) {
  try {
    return await resolveRepoCwd({ repo: args?.repo, path: pathHint });
  } catch (err) {
    if (err instanceof RepoResolveError) return { error: `Error: ${err.message}` };
    throw err;
  }
}

async function toolGitStatus(args) {
  const target = await resolveGitTarget(args);
  if ('error' in target) return target.error;
  return runGit(['status', '--porcelain', '-b'], target);
}

async function toolGitDiff(args) {
  const target = await resolveGitTarget(args, typeof args?.path === 'string' ? args.path : undefined);
  if ('error' in target) return target.error;
  const scopePath = typeof args?.path === 'string' && args.path ? (target.relPath ?? args.path) : undefined;
  const gitArgs = ['diff'];
  if (args?.staged) {
    gitArgs.push('--cached');
  }
  if (scopePath) {
    gitArgs.push('--', scopePath);
  }

  const label = `${gitRepoLabel(target)}git ${gitArgs.join(' ')}`;
  const cwd = target.cwd;
  const policy = getOutputCapPolicy();
  const patchBudget = policy.maxOutputChars - 2_000;

  try {
    const result = await runProcess('git', gitArgs, { cwd });
    const patch = String(result.stdout ?? '');

    if (policy.applyResultCap && patch.trimEnd().length > patchBudget) {
      const numstatArgs = ['diff', '--numstat'];
      if (args?.staged) {
        numstatArgs.push('--cached');
      }
      if (scopePath) {
        numstatArgs.push('--', scopePath);
      }
      const numstatResult = await runProcess('git', numstatArgs, { cwd });
      const { text } = truncateGitDiff(patch, numstatResult.stdout ?? '', {
        maxChars: patchBudget,
        staged: Boolean(args?.staged),
        scopePath,
      });
      return formatProcessOutput(label, { ...result, stdout: text });
    }

    return formatProcessOutput(label, result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `Error running git: ${message}`;
  }
}

async function toolGitLog(args) {
  const target = await resolveGitTarget(args);
  if ('error' in target) return target.error;
  const count = Number(args?.count) || 10;
  return runGit(['log', `--oneline`, `-n`, String(Math.max(1, Math.min(count, 100)))], target);
}

async function toolGitAdd(args) {
  const paths = args?.paths;
  if (!Array.isArray(paths) || paths.length === 0) {
    return 'Error: paths array is required';
  }
  // Every path must land in one repo; staging across repos is one call per repo.
  const targets = [];
  for (const p of paths.map(String)) {
    const target = await resolveGitTarget(args, p);
    if ('error' in target) return target.error;
    targets.push({ ...target, input: p });
  }
  const cwds = [...new Set(targets.map((t) => t.cwd))];
  if (cwds.length > 1) {
    const byRepo = new Map();
    for (const t of targets) {
      const id = t.repo?.id ?? '.';
      byRepo.set(id, [...(byRepo.get(id) ?? []), t.input]);
    }
    const lines = [...byRepo].map(([id, list]) => `- ${id}: ${list.join(', ')}`);
    return `Error: these paths are in different repos; call git_add once per repo with repo set:\n${lines.join('\n')}`;
  }
  return runGit(['add', '--', ...targets.map((t) => t.relPath ?? t.input)], targets[0]);
}

async function toolGitCommit(args) {
  const message = args?.message;
  if (!message || typeof message !== 'string') {
    return 'Error: message is required';
  }
  const target = await resolveGitTarget(args);
  if ('error' in target) return target.error;
  const result = await runGit(['commit', '-m', expandGitmojiShortcodes(message)], target);
  if (String(result).trimStart().startsWith('Error')) {
    return result;
  }
  const codeChange = await codeChangeForGitCommit(target.cwd);
  return withCodeChange(String(result), codeChange);
}

async function toolGitCheckout(args) {
  const branch = args?.branch;
  if (!branch || typeof branch !== 'string') {
    return 'Error: branch is required';
  }
  if (branch.startsWith('-')) {
    return `Error: invalid branch name "${branch}" (cannot start with "-")`;
  }
  const target = await resolveGitTarget(args);
  if ('error' in target) return target.error;
  const { mirrorBranchForCheckout } = await import('../worktree/multi-repo.js');
  const mirrorBranch = await mirrorBranchForCheckout(target.cwd);
  if (mirrorBranch && (args?.create || branch !== mirrorBranch)) return `Error: This chat’s worktree uses ${mirrorBranch}. Use a separate checkout to switch branches.`;
  const gitArgs = args?.create ? ['checkout', '-b', branch] : ['checkout', branch];
  return withWorktreeMutation(target.cwd, () => runGit(gitArgs, target));
}

async function toolGitBranch(args) {
  const target = await resolveGitTarget(args);
  if ('error' in target) return target.error;
  const gitArgs = ['branch', '--no-color'];
  if (args?.all === true) {
    gitArgs.push('--all');
  }
  gitArgs.push('--sort=-committerdate');
  return runGit(gitArgs, target);
}

// ── Code exec ────────────────────────────────────────────────────────────────

const BLOCK_UNTIL_MS_MAX = 120_000;

function clampBlockUntilMs(value) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(Math.floor(n), BLOCK_UNTIL_MS_MAX));
}

function resolveCommandCwd(args) {
  const cwdUser =
    typeof args?.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : '.';
  return resolveSafePath(cwdUser, { write: false });
}

/**
 * @param {string | undefined} chatId
 * @returns {Promise<string>}
 */
async function resolveDefaultCwd(chatId) {
  if (chatId) {
    const { worktreeRoot } = await resolveChatContext(chatId);
    if (worktreeRoot) return worktreeRoot;
  }
  return getEffectiveWorkspaceRoot();
}

/**
 * @param {string} command
 * @param {string} worktreeRoot
 * @param {{ chatId?: string; groupId?: string }} meta
 * @returns {{ command: string; redirected: boolean }}
 */
function guardCdOutsideWorktree(command, worktreeRoot, meta) {
  void meta;
  return _guardCdRaw(command, worktreeRoot);
}

async function resolveBoardSpawnEnv(args, cwd, chatId) {
  try {
    const { resolveBoardTaskSpawnEnvForCommand } = await import(
      '../workspace/board-task-ports.js'
    );
    return await resolveBoardTaskSpawnEnvForCommand({ chatId, cwd });
  } catch {
    return undefined;
  }
}

async function toolExecuteCommand(args, options) {
  if (args?.stop === true) {
    return toolStopCommand(args);
  }

  const shellProfile = await resolveExecuteShellProfile(getEffectiveWorkspaceRoot());
  const runtime = describeShellProfileRuntime(shellProfile).runtime;
  const skipUnixPipeGuard =
    process.platform === 'win32' &&
    (runtime === 'wsl' || runtime === 'git-bash');

  if (typeof args?.command === 'string') {
    const hostKill = assessHostKillCommand(args.command);
    if (hostKill) return hostKill;
    const portBind = assessHostPortBindCommand(args.command);
    if (portBind) return portBind;
    if (!skipUnixPipeGuard) {
      const unixPipe = assessUnixPipeOnWindows(args.command);
      if (unixPipe) return unixPipe + '\nOne-shot interpreter: ' + describeOneShotInterpreter({ command: args.command, shellProfile });
    }
    await unlinkSharedDepsBeforeInstall(args.command, getEffectiveWorkspaceRoot());
  }

  if (args?.background === true) {
    let command = typeof args?.command === 'string' ? args.command.trim() : '';
    if (!command) return 'Error: command is required';

    const chatId = typeof args?.chatId === 'string' ? args.chatId : undefined;

    let cwd;
    /** @type {string | undefined} */
    let worktreeRoot;
    /** @type {string | undefined} */
    let groupId;
    if (typeof args?.cwd === 'string' && args.cwd.trim()) {
      try {
        cwd = resolveCommandCwd(args);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return `Error: ${message}`;
      }
      const ctx = await resolveChatContext(chatId ?? '');
      worktreeRoot = ctx.worktreeRoot;
      groupId = ctx.groupId;
    } else {
      const ctx = await resolveChatContext(chatId ?? '');
      worktreeRoot = ctx.worktreeRoot;
      groupId = ctx.groupId;
      cwd = await resolveDefaultCwd(chatId);
      if (worktreeRoot && (await isGuardCdEnabled())) {
        const guarded = guardCdOutsideWorktree(command, worktreeRoot, { chatId, groupId });
        if (guarded.redirected) command = guarded.command;
      }
    }
    const toolCallId =
      typeof args?.toolCallId === 'string' ? args.toolCallId : undefined;
    const spawnEnv = await resolveBoardSpawnEnv(args, cwd, chatId);

    try {
      const started = await createBackgroundRun({
        command,
        cwd,
        shell: false,
        source: 'agent',
        chatId,
        toolCallId,
        logSubdir: 'terminal',
        shellProfile,
        allowUnsandboxed: args?.allow_unsandboxed === true,
        worktreeRoot: worktreeRoot || undefined,
        ...(spawnEnv ? { env: spawnEnv } : {}),
      });
      if (started.error) return started.error;
      const blockUntilMs = clampBlockUntilMs(args?.block_until_ms);
      // Always watch the first seconds, so an early crash comes back as a
      // failure instead of a run that looks alive (usability review item 2).
      const watched = await watchBackgroundStart(started.runId, blockUntilMs);
      if (watched.failure) return watched.failure;
      if (watched.finished) {
        // Same fields as a run still going, plus how it ended.
        return JSON.stringify(
          {
            ok: true,
            background: true,
            finished: true,
            exitCode: 0,
            interpreter: describeOneShotInterpreter({ command, shellProfile }),
            runId: started.runId,
            pid: started.pid,
            logPath: started.logPath,
            startedAt: started.startedAt,
            output: watched.tail,
          },
          null,
          2,
        );
      }
      const rawOutput = blockUntilMs > 0 ? watched.output : '';
      // Same head/tail and budget controls as the blocking path — read_command_log
      // has the whole log either way.
      const output = rawOutput
        ? capTextOutput(sliceStreamLines(rawOutput, resolveOutputSliceFromArgs(args)), {
            middleElide: true,
            footerHint: 'read the rest with read_command_log',
          }).text
        : '';
      return JSON.stringify(
        {
          ok: true,
          background: true,
          interpreter: describeOneShotInterpreter({ command, shellProfile }),
          runId: started.runId,
          pid: started.pid,
          logPath: started.logPath,
          startedAt: started.startedAt,
          output,
        },
        null,
        2,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return `Error: ${message}`;
    }
  }

  const rawCommand = args?.command;
  if (!rawCommand || typeof rawCommand !== 'string') {
    return 'Error: command is required';
  }

  const chatId = typeof args?.chatId === 'string' ? args.chatId : undefined;
  const toolCallId = typeof args?.toolCallId === 'string' ? args.toolCallId : undefined;

  let command = rawCommand;
  let cwd;
  /** @type {string | undefined} */
  let worktreeRoot;
  /** @type {string | undefined} */
  let groupId;
  if (typeof args?.cwd === 'string' && args.cwd.trim()) {
    try {
      cwd = resolveCommandCwd(args);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return `Error: ${message}`;
    }
    const ctx = await resolveChatContext(chatId ?? '');
    worktreeRoot = ctx.worktreeRoot;
    groupId = ctx.groupId;
  } else {
    const ctx = await resolveChatContext(chatId ?? '');
    worktreeRoot = ctx.worktreeRoot;
    groupId = ctx.groupId;
    cwd = worktreeRoot ?? getEffectiveWorkspaceRoot();
    if (worktreeRoot && await isGuardCdEnabled()) {
      const guarded = guardCdOutsideWorktree(rawCommand, worktreeRoot, { chatId, groupId });
      if (guarded.redirected) command = guarded.command;
    }
  }
  const spawnEnv = await resolveBoardSpawnEnv(args, cwd, chatId);

  // Relative paths in the command start at its cwd's folder; other folders are
  // tracked only when the command names them.
  const roots = mutationRoots('execute_command', { command, cwd }, getEffectiveWorkspaceRoot(), getEffectiveAddedFolders());
  const workspaceRoot = roots[0];
  const snapshots = await Promise.all(roots.map(root => captureWorkspaceSnapshot(root)));
  const beforeFileContents = new Map();
  const heuristicRel = String(command).match(
    /\bsed\s+(?:-[^\s]+\s+)*['"]?([^'"\s|>]+)['"]?/i,
  )?.[1];
  if (heuristicRel) {
    beforeFileContents.set(
      heuristicRel,
      await readHeuristicFileSnapshot(workspaceRoot, heuristicRel),
    );
  }

  try {
    const output = await executeCommandBlocking({
      command,
      cwd,
      shell: false,
      chatId,
      toolCallId,
      signal: options?.abortSignal,
      timeoutMs: typeof args?.timeout_ms === 'number' ? args.timeout_ms : undefined,
      shellProfile,
      allowUnsandboxed: args?.allow_unsandboxed === true,
      worktreeRoot: worktreeRoot || undefined,
      outputSlice: resolveOutputSliceFromArgs(args),
      ...(spawnEnv ? { env: spawnEnv } : {}),
    });
    const interpreter = describeOneShotInterpreter({ command, shellProfile });
    if (String(output).trimStart().startsWith('Error')) {
      return `${output}\nOne-shot interpreter: ${interpreter}`;
    }
    const changes = await Promise.all(roots.map((root, index) => resolveExecuteCommandCodeChange({
      cwd: root, command, beforeSnapshot: snapshots[index],
      beforeFileContents: index === 0 ? beforeFileContents : new Map(),
    })));
    const codeChange = joinFolderCodeChanges(changes.map((change, index) => ({ change, root: roots[index] })), getEffectiveWorkspaceRoot());
    return withCodeChange(`${output}\nOne-shot interpreter: ${interpreter}`, codeChange);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `Error: ${message}`;
  }
}

async function toolReadCommandLog(args) {
  const runId = typeof args?.run_id === 'string' ? args.run_id.trim() : '';
  if (!runId) return 'Error: run_id is required';

  const policy = getOutputCapPolicy();
  const hasExplicitMax =
    typeof args?.max_bytes === 'number' && Number.isFinite(args.max_bytes);
  const maxBytes = hasExplicitMax
    ? Math.max(1024, Math.min(Math.floor(args.max_bytes), 512 * 1024))
    : policy.applyResultCap
      ? 64 * 1024
      : 512 * 1024;

  try {
    const snapshot = await readCommandLogSnapshot(runId, maxBytes);
    return JSON.stringify(snapshot, null, 2);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `Error: ${message}`;
  }
}

async function toolListRunningCommands(args) {
  const chatId =
    typeof args?.chat_id === 'string' && args.chat_id.trim()
      ? args.chat_id.trim()
      : undefined;
  const runs = await listKnownActiveRuns({
    source: 'agent',
    ...(chatId ? { chatId } : {}),
  });
  return JSON.stringify({ ok: true, runs }, null, 2);
}

async function toolRunJavascript(args, options) {
  const code = args?.code;
  if (!code || typeof code !== 'string') {
    return 'Error: code is required';
  }

  try {
    const node = resolveUserCodeNode();
    return await executeCommandBlocking({
      command: node.command,
      args: ['-e', code],
      ...(node.env ? { env: node.env } : {}),
      cwd: getEffectiveWorkspaceRoot(),
      shell: false,
      signal: options?.abortSignal,
      timeoutMs: COMMAND_TIMEOUT_MS,
      allowUnsandboxed: args?.allow_unsandboxed === true,
      chatId: typeof args?.chatId === 'string' ? args.chatId : undefined,
      toolCallId: typeof args?.toolCallId === 'string' ? args.toolCallId : undefined,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `Error: ${message}`;
  }
}

async function resolvePythonBin(cwd) {
  const candidates =
    process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'];
  let lastError = '';

  for (const bin of candidates) {
    try {
      await runProcess(bin, ['--version'], { cwd, timeout: 5_000 });
      return { bin };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  return { error: lastError };
}

async function toolRunPython(args, options) {
  const code = args?.code;
  if (!code || typeof code !== 'string') {
    return 'Error: code is required';
  }

  const cwd = getEffectiveWorkspaceRoot();
  const resolved = await resolvePythonBin(cwd);
  if (!resolved.bin) {
    return `Error: could not run Python (${resolved.error || 'no interpreter found'})`;
  }

  try {
    return await executeCommandBlocking({
      command: resolved.bin,
      args: ['-c', code],
      cwd,
      shell: false,
      signal: options?.abortSignal,
      timeoutMs: COMMAND_TIMEOUT_MS,
      allowUnsandboxed: args?.allow_unsandboxed === true,
      chatId: typeof args?.chatId === 'string' ? args.chatId : undefined,
      toolCallId: typeof args?.toolCallId === 'string' ? args.toolCallId : undefined,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `Error: ${message}`;
  }
}

// ── Utility ──────────────────────────────────────────────────────────────────

async function toolSendNotification(args) {
  const title = String(args?.title ?? 'Minnow');
  const message = String(args?.message ?? args?.body ?? '');
  if (!message) {
    return 'Error: message is required';
  }

  const platform = process.platform;

  try {
    if (platform === 'darwin') {
      const script = `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)}`;
      await execFileAsync('osascript', ['-e', script]);
      return `Notification sent: ${title}`;
    }

    if (platform === 'linux') {
      await execFileAsync('notify-send', [title, message]);
      return `Notification sent: ${title}`;
    }

    if (platform === 'win32') {
      const psScript = [
        'Add-Type -AssemblyName System.Windows.Forms',
        `[System.Windows.Forms.MessageBox]::Show(${JSON.stringify(message)}, ${JSON.stringify(title)})`,
      ].join('; ');
      await execFileAsync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { windowsHide: true },
      );
      return `Notification shown: ${title}`;
    }

    return `Error: notifications not supported on ${platform}`;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `Error sending notification: ${msg}`;
  }
}

const SERVER_TOOL_HANDLERS = {
  get_datetime: toolGetDatetime,
  calculate: toolCalculate,
  wait: async (args, options) => {
    const parsed = parseWaitDuration(args.duration);
    if (!parsed.ok) return parsed.error;
    await waitWithSignal(parsed.ms, options?.abortSignal);
    return `Waited ${formatWaitDuration(parsed.ms)}. ${typeof args.reason === 'string' ? args.reason.trim() : ''}`.trim();
  },
  ...Object.fromEntries(Object.entries(ACTION_TOOL_HANDLERS).map(([name, handler]) => [name, async (args, options) => JSON.stringify(await handler({ ...args, chatId: options?.activityChatId || args?.chatId }))])),
  ...Object.fromEntries(Object.entries(AUTOMATION_TOOL_HANDLERS).map(([name, handler]) => [name, async (args, options) =>
    JSON.stringify(await handler(args ?? {}, { workspaceRoot: options?.workspaceRoot || getEffectiveWorkspaceRoot() }), null, 2)])),
  ...Object.fromEntries(Object.entries(MODEL_TOOL_HANDLERS).map(([name, handler]) => [name, async (args, options) =>
    JSON.stringify(await handler(args ?? {}, { signal: options?.abortSignal }), null, 2)])),
  web_search_ddg: toolWebSearchDdg,
  web_search_tavily: toolWebSearchTavily,
  web_map: async (args, options) => runTavilyMap(args, await readTavilyApiKeyFromConfig(), options?.abortSignal),
  web_extract: async (args, options) => runTavilyExtract(args, await readTavilyApiKeyFromConfig(), options?.abortSignal),
  web_search_searxng: toolWebSearchSearxng,
  fetch_web_content: toolFetchWebContent,
  rag_web_content: toolRagWebContent,
  list_directory: toolListDirectory,
  read_file: toolReadFile,
  read_file_range: toolReadFileRange,
  save_file: lockTextWrite(toolSaveFile),
  apply_patch: toolApplyPatch,
  append_file: lockTextWrite(toolAppendFile),
  insert_at_line: lockTextWrite(toolInsertAtLine),
  replace_text_in_file: lockTextWrite(toolReplaceTextInFile),
  search_in_file: toolSearchInFile,
  grep: toolGrep,
  make_directory: toolMakeDirectory,
  move_file: toolMoveFile,
  copy_file: toolCopyFile,
  import_workspace_file: toolImportWorkspaceFile,
  delete_path: toolDeletePath,
  find_files: toolFindFiles,
  get_file_metadata: toolGetFileMetadata,
  present_files: toolPresentFiles,
  show_visual: toolShowVisual,
  git_status: toolGitStatus,
  git_diff: toolGitDiff,
  git_log: toolGitLog,
  git_add: toolGitAdd,
  git_commit: toolGitCommit,
  git_checkout: toolGitCheckout,
  git_branch: toolGitBranch,
  execute_command: toolExecuteCommand,
  read_command_log: toolReadCommandLog,
  list_running_commands: toolListRunningCommands,
  stop_command: toolStopCommand,
  start_background_command: toolStartBackgroundCommand,
  stop_background_command: toolStopBackgroundCommand,
  manage_dev_servers: toolManageDevServers,
  godot_inspect: toolGodotInspect,
  godot_control: toolGodotControl,
  run_javascript: toolRunJavascript,
  run_python: toolRunPython,
  send_notification: toolSendNotification,
  read_document: toolReadDocument,
  create_pdf: toolCreatePdf,
  create_spreadsheet: toolCreateSpreadsheet,
  create_word_document: toolCreateWordDocument,
  run_impeccable: (args) =>
    toolRunImpeccable(
      args,
      getAppRoot(),
      getEffectiveWorkspaceRoot(),
      ensureImpeccableSkillInstalled(getAppRoot()),
    ),
  load_impeccable_context: () =>
    toolLoadImpeccableContext(
      ensureImpeccableSkillInstalled(getAppRoot()),
      getEffectiveWorkspaceRoot(),
    ),
  load_aesthetics_reference: () => toolLoadAestheticsReference(getAppRoot()),
  load_skill: (args) => toolLoadSkill(args, getAppRoot()),
  get_lsp_diagnostics: async (args) => {
    const { getLspDiagnostics, withLspFile } = await import('../lsp/manager.js');
    return withLspFile(String(args?.path ?? ''), (file, label) => getLspDiagnostics(file, { label }));
  },
  memory_search: toolMemorySearch,
  memory_read: toolMemoryRead,
  memory_save: toolMemorySave,
  memory_forget: toolMemoryForget,
  plugin_inspect: async args => JSON.stringify(await inspectPlugins(args)),
  plugin_manage: async args => JSON.stringify(await pluginManage(args)),
  minnow_docs_search: toolMinnowDocsSearch,
  minnow_docs_read: toolMinnowDocsRead,
  minnow_docs_list: toolMinnowDocsList,
  fluid_rewatch: toolFluidRewatch,
  fluid_events: toolFluidEvents,
  manage_brain: toolManageBrain,
  search_settings: toolSearchSettings,
  get_settings: toolGetSettings,
  update_settings: toolUpdateSettings,
  repo_map: toolRepoMap,
  find_symbol: toolFindSymbol,
  who_calls: toolWhoCalls,
  read_symbol: toolReadSymbol,
  read_diagnostics: async (args) => {
    const { loadGroupedErrors, loadDiagnosticLogTail } = await import('../diagnostics/store.js');
    const { formatDiagnosticReportMarkdown } = await import('../diagnostics/redact.js');
    const { buildDiagnosticsHealth } = await import('../diagnostics/middleware.js');
    const format = typeof args?.format === 'string' ? args.format : 'summary';
    const source =
      args?.source === 'renderer' || args?.source === 'server' || args?.source === 'electron'
        ? args.source
        : 'all';
    const maxLines = Number(args?.maxLines) || 50;

    if (format === 'report') {
      const health = await buildDiagnosticsHealth();
      const errors = await loadGroupedErrors({ maxLines: 100, source, redact: true });
      const logLines = await loadDiagnosticLogTail({ maxLines: 50, redact: true });
      return formatDiagnosticReportMarkdown({
        version: health.version,
        platform: health.platform,
        nodeVersion: health.nodeVersion,
        electronVersion: health.electronVersion,
        health,
        errors,
        logLines,
      });
    }

    const errors = await loadGroupedErrors({ maxLines, source, redact: true });
    const health = await buildDiagnosticsHealth();
    return JSON.stringify(
      {
        health: {
          version: health.version,
          platform: health.platform,
          components: health.components,
          lastError: health.lastError,
        },
        errors,
      },
      null,
      2,
    );
  },
};

// ── Dispatch ─────────────────────────────────────────────────────────────────

// Renderer compatibility and server-owned calls share the same short checkout
// boundary. Do not include coordination/wait tools: they can wait for a child.
const CHECKOUT_MUTATING_TOOLS = new Set([
  'save_file', 'apply_patch', 'append_file', 'insert_at_line', 'replace_text_in_file',
  'make_directory', 'move_file', 'copy_file', 'delete_path', 'create_pdf',
  'create_spreadsheet', 'create_word_document', 'git_add', 'git_commit', 'git_checkout',
  'execute_command', 'run_javascript', 'run_python',
]);

/** Folders to lock for one call, for the server tool context it runs in. */
function toolMutationRoots(name, args) {
  return mutationRoots(name, args ?? {}, getEffectiveWorkspaceRoot(), getEffectiveAddedFolders());
}

/** Whether `name` takes the checkout lock, so a chat can take the same locks around its own journal. */
export function mutatesCheckout(name) {
  return CHECKOUT_MUTATING_TOOLS.has(name);
}

/** Exact handler availability for execution hosts; it does not grant permission. */
export function isServerToolAvailable(name) {
  return Object.hasOwn(SERVER_TOOL_HANDLERS, name) || isPluginToolName(name) || isMcpToolName(name) || isAgentBrowserTool(name);
}

/**
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 * @param {{ modeId?: string, turnClamp?: 'read-only'|'plans'|'lead'|null, workspaceRoot?: string, runtimeOwner?: { chatId: string, runId: string, agentId: string }, agentActivity?: boolean, activityChatId?: string, abortSignal?: AbortSignal, pluginRelease?: string, filesystemAccessCeiling?: 'workspace'|'full', shellSandboxMode?: 'off'|'prefer'|'require', approvedOutsideWorkspace?: boolean, approvedNetwork?: { origin: string, category: string } | null }} [options]
 */
export async function executeServerTool(name, args, options = {}) {
  const fsAccess = await getFilesystemAccessFromConfig();
  // Full access reaches the whole disk; otherwise only a call the permission
  // gate approved (or auto-allowed) may resolve paths outside the workspace.
  const allowOutsideWorkspace = options.filesystemAccessCeiling === 'workspace' ? false
    : fsAccess === 'full' || options.approvedOutsideWorkspace === true;
  const toolsRaw = await readConfigJson('tools.json');
  const tools = normalizeToolConfig(toolsRaw);
  const outputPolicy = resolveOutputCapPolicy(tools.toolOutput, args ?? {});
  // The fetch reaches a non-public address only when the permission gate
  // approved that origin for this call; otherwise public addresses only.
  return runWithNetworkApproval(parseNetworkApproval(options.approvedNetwork), () => runWithToolContext(async () => {
    return runWithOutputCapPolicy(outputPolicy, async () => {
    try {
      const workspaceRoot = getEffectiveWorkspaceRoot();
      if (options.turnClamp) {
        const action = classifyToolCall(name, args, { workspaceRoots: [workspaceRoot], workspaceFolders: getEffectiveAddedFolders(), toolHint: getMcpToolHint(name), homeDir: homedir(), minnowHome: getMinnowHome(), envDirs: shellEnvDirs(), ownPorts: ownListeningPorts() });
        const verdict = decidePermission('full', action, { clamp: options.turnClamp });
        if (verdict.decision === 'deny') return { result: `Error: ${verdict.reason}` };
        if (action.planScoped && (options.turnClamp === 'plans' || options.turnClamp === 'lead')) {
          args = resolvePlanWriteArgs('plan', name, args, workspaceRoot, { lexicalScopeChecked: true });
        }
      } else {
        args = resolvePlanWriteArgs(options.modeId, name, args, workspaceRoot);
      }
      if (isPluginToolName(name)) {
        const result = await callPluginTool(name, args ?? {}, { pluginRelease: options.pluginRelease });
        return { result: wrapServerToolResult(name, args ?? {}, String(result)) };
      }
      if (isMcpToolName(name)) {
        const result = await callMcpTool(name, args ?? {});
        return { result: wrapServerToolResult(name, args ?? {}, String(result)) };
      }
      if (isAgentBrowserTool(name)) {
        return await executeAgentBrowserTool(name, args ?? {}, {
          runtimeOwner: options.runtimeOwner,
        });
      }
      const handler = SERVER_TOOL_HANDLERS[name];
      if (!handler) {
        return { result: `Not implemented: ${name}` };
      }
      if (name === 'web_search_ddg' || name === 'web_search_searxng') {
        const unsupported = unsupportedSearchOptions(args ?? {}, name);
        if (unsupported) return { result: unsupported };
      }
      const execute = async () => {
        const out = await handler(args ?? {}, options);
        // Record provenance before releasing the boundary: a queued chat can
        // switch branches as soon as the mutation completes.
        if (out?.codeChange) {
          const { change, root } = attributeCodeChange(out.codeChange, getEffectiveWorkspaceRoot(), getEffectiveAddedFolders());
          out.codeChange = await withCodeChangeCheckout(change, root);
        }
        return out;
      };
      const out = CHECKOUT_MUTATING_TOOLS.has(name)
        ? await withCoordinatedWorktreeMutations(toolMutationRoots(name, args), execute, { signal: options.abortSignal })
        : await execute();
      if (out?.codeChange?.source === 'file-tool' && (options.agentActivity || options.runtimeOwner)) {
        try {
          const { recordCodeActivity } = await import('../activity/store.js');
          recordCodeActivity(out.codeChange.workspacePath ?? getEffectiveWorkspaceRoot(), {
            ...out.codeChange, source: 'agent',
            paths: out.codeChange.paths ?? [out.codeChange.path].filter(Boolean),
            // runtimeOwner.chatId is a browser-runtime key (a board id for board runs), not always a chat.
            chatId: options.activityChatId,
          });
        } catch (error) { console.warn('[activity] File edit could not be recorded', error); }
      }
      if (out && typeof out === 'object' && 'result' in out) {
        return {
          ...out,
          result: wrapServerToolResult(name, args ?? {}, String(out.result)),
        };
      }
      return { result: wrapServerToolResult(name, args ?? {}, String(out)) };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { result: `Error: ${message}` };
    }
    });
  }, {
    allowOutsideWorkspace,
    workspaceRoot: options.workspaceRoot,
    workspaceFolders: options.workspaceFolders,
    abortSignal: options.abortSignal,
    enforceWorkspace: options.filesystemAccessCeiling === 'workspace',
    shellSandboxMode: options.shellSandboxMode,
  }));
}

const NETWORK_APPROVAL_CATEGORIES = new Set(['private', 'loopback', 'link-local', 'metadata']);

/**
 * A network approval from a gate (or a tool request body), or null.
 * @param {unknown} value
 * @returns {{ origin: string, category: import('../../src/lib/network-target.mjs').NetworkCategory } | null}
 */
function parseNetworkApproval(value) {
  if (!value || typeof value !== 'object') return null;
  const { origin, category } = /** @type {{ origin?: unknown, category?: unknown }} */ (value);
  if (typeof origin !== 'string' || typeof category !== 'string' || !NETWORK_APPROVAL_CATEGORIES.has(category)) return null;
  try {
    const parsed = new URL(origin);
    if (parsed.origin !== origin) return null;
  } catch { return null; }
  return { origin, category: /** @type {any} */ (category) };
}

// ── Middleware ───────────────────────────────────────────────────────────────

const MAX_TOOLS_BODY_BYTES = 32 * 1024 * 1024;

const WORKSPACE_FILE_ACTIONS = new Set([
  'list_directory', 'grep', 'get_file_metadata', 'read_file_range',
  'save_file', 'make_directory', 'move_file', 'copy_file', 'delete_path',
]);

function readJsonBody(req, maxBytes = MAX_TOOLS_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function statusForToolsBodyError(err) {
  const message = err instanceof Error ? err.message : String(err);
  if (message === 'Body too large') return 413;
  return 400;
}

export function createToolsMiddleware() {
  return async (req, res, next) => {
    const url = req.url?.split('?')[0] ?? '';

    if (!url.startsWith('/api/tools')) {
      next();
      return;
    }

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    if (url === '/api/tools/ping' && req.method === 'GET') {
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (url === '/api/tools/code-change-for-commit' && req.method === 'POST') {
      res.setHeader('Content-Type', 'application/json');
      try {
        const body = await readJsonBody(req);
        const sha = typeof body?.sha === 'string' ? body.sha.trim() : '';
        if (!sha) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'Missing or invalid "sha"' }));
          return;
        }
        const codeChange = await codeChangeForGitCommit(getEffectiveWorkspaceRoot(), sha);
        res.statusCode = 200;
        res.end(JSON.stringify({ codeChange: codeChange ?? null }));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.statusCode = statusForToolsBodyError(err);
        res.end(JSON.stringify({ error: message }));
      }
      return;
    }

    const workspaceFileAction = url === '/api/tools/workspace-files';
    if ((url === '/api/tools' || workspaceFileAction) && req.method === 'POST') {
      res.setHeader('Content-Type', 'application/json');
      try {
        const body = await readJsonBody(req);
        const name = body?.name;
        const args = body?.args ?? {};
        if (!name || typeof name !== 'string') {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'Missing or invalid "name"' }));
          return;
        }
        if (workspaceFileAction && !WORKSPACE_FILE_ACTIONS.has(name)) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'Unknown workspace file action' }));
          return;
        }
        const modeId = workspaceFileAction ? undefined : resolveModeIdFromToolsBody(body);
        const planWriteBlock = blockPlanModeWrite(modeId, name, args);
        if (planWriteBlock) {
          res.statusCode = 200;
          res.end(JSON.stringify({ result: planWriteBlock }));
          return;
        }

        if (modeId === 'plan' && name === 'update_settings') {
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              result: 'Error: Plan mode does not allow update_settings. Use launch_minnow_app to open Settings.',
            }),
          );
          return;
        }

        let workspaceRoot;
        if (body?.workspaceRoot != null) {
          if (typeof body.workspaceRoot !== 'string' || !body.workspaceRoot.trim()) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: 'Invalid workspaceRoot' }));
            return;
          }
          try {
            workspaceRoot = await validateAllowedWorkspaceRoot(body.workspaceRoot);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            res.statusCode = 400;
            res.end(JSON.stringify({ error: message }));
            return;
          }
        }

        if (workspaceFileAction) {
          const action = classifyToolCall(name, args, {
            workspaceRoots: [workspaceRoot ?? getEffectiveWorkspaceRoot()],
            workspaceFolders: foldersBeside(getRequestWorkspaceRoot(), workspaceRoot),
            homeDir: homedir(),
            minnowHome: getMinnowHome(),
            envDirs: shellEnvDirs(),
            ownPorts: ownListeningPorts(),
          });
          if (action.floor) {
            res.statusCode = 200;
            res.end(JSON.stringify({ result: 'Error: Access to Minnow’s encryption key and secret stores is restricted.' }));
            return;
          }
        }

        // Obsolete sidebar searches must stop walking the disk after fetch aborts.
        const toolController = isPluginToolName(name) || name === 'grep' || name === 'find_files' ||
          name === 'web_map' || name === 'web_extract' || name === 'web_search_tavily'
          ? new AbortController() : null;
        const onDisconnected = () => { if (!res.writableEnded) toolController?.abort(); };
        if (toolController) res.once('close', onDisconnected);
        let out;
        try {
          out = await executeServerTool(name, args, workspaceFileAction ? {
            workspaceRoot,
            // A view on another checkout still shows its workspace's other folders.
            workspaceFolders: foldersBeside(getRequestWorkspaceRoot(), workspaceRoot),
            filesystemAccessCeiling: 'workspace',
            abortSignal: toolController?.signal,
          } : {
            modeId, turnClamp: normalizeTurnClamp(body?.turnClamp), workspaceRoot, runtimeOwner: body?.runtimeOwner, agentActivity: body?.agentActivity === true,
            activityChatId: typeof body?.activityChatId === 'string' ? body.activityChatId : undefined,
            pluginRelease: typeof body?.pluginRelease === 'string' ? body.pluginRelease : undefined,
            approvedOutsideWorkspace: body?.approvedOutsideWorkspace === true,
            approvedNetwork: parseNetworkApproval(body?.approvedNetwork),
            abortSignal: toolController?.signal,
          });
        } finally { res.removeListener('close', onDisconnected); }
        res.statusCode = 200;
        const payload = { result: String(out.result ?? '') };
        if (Array.isArray(out.attachments) && out.attachments.length > 0) {
          payload.attachments = out.attachments;
        }
        if (out.codeChange && typeof out.codeChange === 'object') {
          payload.codeChange = out.codeChange;
        }
        res.end(JSON.stringify(payload));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.statusCode = statusForToolsBodyError(err);
        res.end(JSON.stringify({ error: message }));
      }
      return;
    }

    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Not found' }));
  };
}

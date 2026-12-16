# Dictate prompts and read replies aloud

Dictation and read aloud work as soon as Minnow is installed. Both run on your computer, and nothing you say leaves it unless you choose a provider.

## Dictate

1. Select the microphone in the composer, or press **Ctrl+Shift+D** (**⌘⇧D** on a Mac). Allow microphone access the first time you are asked.
2. Speak. Words appear as you talk and settle at each pause.
3. Select the microphone again, or press the shortcut again, to stop. Hold the shortcut instead to talk only while it is held.

The first time you dictate, Minnow may still be downloading its speech model. You can talk anyway: the microphone shows how far along the download is and your words appear once it is ready.

Dictation hears English and 24 European languages, and follows your computer's language unless you choose one in **Settings → General → Voice**. For other languages, choose a provider there.

## Read a reply aloud

Select the speaker button on a reply. A small **Reading** bar appears at the bottom of the window while it plays, with the speed and a stop button; press **Esc** to stop. Turn on **Read replies automatically** in Settings to hear each reply in the chat you are looking at when it finishes.

## Settings → General → Voice

- **Status** says whether voice is ready and shows any download in progress. **Try it** listens to you, shows what it heard, and reads it back.
- **Dictation**: on or off, the language, **Higher accuracy** (a larger model that is slower to start), and whether to stop listening after a pause.
- **Read aloud**: on or off, the voice (select one to hear it, select it again to choose it), the speed, and automatic reading.
- **Microphone and speaker**: which devices to use, and audio processing.
- **Use a provider instead**: send dictation or read aloud to an OpenAI-compatible service instead, or read with your system's own voice. A provider receives your audio for dictation, or the reply text for read aloud.
- **Storage**: the space the voice models use, with a button to remove them. They download again the next time you use voice.

On Windows, the system voice list shows only the voices Windows makes available to apps; voices added under Windows Settings → Speech may not appear. The on-device voices sound more natural.

## What downloads

Voice models download in the background after setup, about 460 MB for English: speech recognition (NVIDIA Parakeet, CC-BY-4.0) and the read-aloud voice (Kokoro, Apache-2.0). Other languages, or Higher accuracy, use a larger multilingual recognition model instead: a 490 MB download that takes about 670 MB on disk. Both run with sherpa-onnx on the processor.

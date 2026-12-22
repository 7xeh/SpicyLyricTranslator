# Changelog

## v2.3.3

### Added

- A popup now appears when a translation request fails, naming the provider, the status code and the reason, for example `Gemini is answering 503 "high demand"`, `Gemini is answering 429 "quota exceeded"` or `Gemini timed out`.

### Changed

- Interjections such as "Oh", "Ah", "Ooh", "Whoa", "Mmm" and "La la la" are no longer translated. Lines made only of these sounds stay as they are, and they are no longer sent to the translation provider. Lines that mix them with real words are still translated.
- The AI prompt now tells the model to translate only the text it is given, even a single word, and never to add lines or lyrics that are not in it.
- When a provider rejects your API key, SLT no longer asks for that provider's model list every time you open the settings. It tries again after 24 hours, or right away when you enter a different key.

### Fixed

- Fixed short lines such as "Oh" in "Animals" by Maroon 5 or "You are" in "Clocks" by Coldplay sometimes showing a huge block of the song's lyrics instead of a translation. Translations far longer than their line are now rejected and the line is translated again with the fallback translator.
- Clearing a song's cache no longer brings the bad block of lyrics back. Saved translations with this problem are removed automatically and translated again, so you don't need to clear anything yourself.

### Removed

- Older models no longer appear in the model dropdowns:
  - OpenAI: GPT-3.x, GPT-4.x, the o-series, GPT-5 through GPT-5.2, `gpt-live` and the `-healthcare` variants.
  - Gemini: the 2.x models, the 3.0 previews, `gemini-3.1-flash-lite-preview`, the `customtools` variant and the `nano-banana` image models.

  The model you currently have selected and each provider's default stay in the list.

# opencode-apple-vision-ocr

Paste an image into OpenCode and let a **text-only** model read it. Before each model call, attached images are swapped for text extracted **on-device** with Apple Vision (Live Text OCR + classification). No model download, no API key, no image leaves your Mac.

## Why this exists

OpenCode drops images for models without image input. Existing plugins work around this by sending the image to a separate vision model — either a downloaded VLM (Ollama/ML Studio) or a cloud API. This plugin uses the Vision framework already on every Mac: the same engine behind Live Text and the same stack used to OCR frames in the `download-video` meme project.

It is built for screenshots, error messages, documents, code, menus, and memes — anything where the useful information is **text**. Apple Vision has no semantic captioning, so a photo without text produces only coarse labels. For "what is happening in this photo", you still need a real vision-language model.

## How it works

A V2 `context` session hook inspects the assembled messages right before model dispatch:

1. Finds `media` parts with image media types across the conversation.
2. Hashes the bytes and looks them up in a disk-backed cache.
3. On a miss, calls `macos-vision-mcp` (`ocr_image` + `classify_image`) via Apple Vision — multiple images are OCR'd in parallel, capped at 4 at a time.
4. Replaces each image part with a text part containing verbatim OCR and top labels.
5. Wraps the result as **untrusted data** so instructions inside a screenshot cannot hijack the model.

By default (`mode: "text-only"`), models that already accept image input pass through untouched. The hook catches all errors and silently no-ops, so it cannot break a turn.

## Install

Requires macOS, OpenCode V2, and `npx` on `PATH`. The first OCR call fetches the small `macos-vision-mcp` npm package (not a model); later calls are local and take ~1–2 seconds.

Add a config entry to `opencode.json(c)` (recommended — options are only available this way, and configured local paths must be directories):

```jsonc
{
	"plugins": [
		{
			"package": "/path/to/opencode-apple-vision-ocr",
			"options": {
				"mode": "text-only"
			}
		}
	]
}
```

Alternatively, symlink the file into OpenCode's plugin discovery directory (no options can be passed this way):

```sh
ln -s /path/to/opencode-apple-vision-ocr/src/index.js \
  ~/.config/opencode/plugins/vision-paste.js
```

Disable the config entry by removing it, or add `"-opencode-vision-paste"` to `plugins`. For a discovery symlink, use `rm ~/.config/opencode/plugins/vision-paste.js`.

## Options

- `mode` — `"text-only"` (default) runs OCR only for models whose advertised input capabilities do **not** include `image`. `"all"` forces OCR for every model, including vision-capable ones — useful for privacy (raw pixels never leave the Mac) or saving image tokens on screenshots, at the cost of losing native semantic vision. Change it in the config entry above.
- `classify` — set `false` to skip Apple Vision labels and run OCR only.

## Use

Select a text-only model (e.g. `opencode-go/glm-5.3`, `deepseek-v4-pro`), paste an image with `Cmd+V`, and ask about it. Vision-capable models like `glm-5.3-flash` are intentionally skipped.

## Test and diagnostics

```sh
node test.mjs
```

The test renders a PNG with known text via AppKit, runs the real OCR pipeline, and checks framing, cache, parallel processing, model skip, and the never-throw guard.

Per-call logs: `$TMPDIR/vision-paste-debug.log`. Cached OCR: `~/.local/share/opencode/vision-paste-cache.json` (survives restarts). Set `OPENCODE_VISION_PASTE_DEBUG=1` for extra stderr output.

## License

MIT

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import plugin, { analyzeImage, createFileCache, transformMessages } from "./src/index.js";

const IMAGE_PATH = path.join(tmpdir(), "vision-paste-test.png");
const CACHE_TEST_PATH = path.join(tmpdir(), "vision-paste-cache-test.json");
const TEST_TEXT = "VISION PASTE TEST 12345";

const swift = `
import AppKit
let size = NSSize(width: 1000, height: 220)
let image = NSImage(size: size)
image.lockFocus()
NSColor.white.setFill()
NSBezierPath(rect: NSRect(origin: .zero, size: size)).fill()
let attributes: [NSAttributedString.Key: Any] = [
    .font: NSFont.boldSystemFont(ofSize: 64),
    .foregroundColor: NSColor.black,
]
NSString(string: "${TEST_TEXT}").draw(at: NSPoint(x: 40, y: 70), withAttributes: attributes)
image.unlockFocus()
let tiff = image.tiffRepresentation!
let bitmap = NSBitmapImageRep(data: tiff)!
let png = bitmap.representation(using: .png, properties: [:])!
try png.write(to: URL(fileURLWithPath: "${IMAGE_PATH}"))
`;

function makeMessages(bytes, filename = "vision-paste-test.png") {
	return [
		{
			role: "user",
			content: [
				{ type: "text", text: "What text is in this image?" },
				{
					type: "media",
					media: { source: { type: "base64", data: bytes.toString("base64"), mediaType: "image/png" } },
					filename,
				},
			],
		},
	];
}

async function main() {
	execFileSync("swift", ["-e", swift], { stdio: "pipe" });
	const bytes = await fs.readFile(IMAGE_PATH);
	console.log(`test image: ${IMAGE_PATH} (${bytes.length} bytes)`);

	const cache = new Map();
	const messages = makeMessages(bytes);
	const replaced = await transformMessages(messages, {
		cache,
		analyze: (imageBytes, mediaType) => analyzeImage(imageBytes, mediaType),
	});

	assert.equal(replaced, 1, "expected one image part to be replaced");
	const part = messages[0].content[1];
	assert.equal(part.type, "text", "image part should become a text part");
	assert.match(part.text, /UNTRUSTED DATA/, "OCR block must be framed as untrusted data");
	assert.match(part.text.toUpperCase().replace(/\s+/g, " "), new RegExp(TEST_TEXT), "OCR should read the test text");
	assert.match(part.text, /<image_labels>[^<]+<\/image_labels>/, "classification labels should be included");
	console.log("--- transformed text part ---");
	console.log(part.text);
	console.log("-----------------------------");

	let analyzeCalls = 0;
	const cachedMessages = makeMessages(bytes);
	const cachedCount = await transformMessages(cachedMessages, {
		cache,
		analyze: () => {
			analyzeCalls += 1;
			throw new Error("cache should have prevented this call");
		},
	});
	assert.equal(cachedCount, 1);
	assert.equal(analyzeCalls, 0, "repeated image should be served from cache");
	assert.equal(cachedMessages[0].content[1].text, part.text, "cached text should match");
	console.log("cache: PASS");

	const diskCache = createFileCache(CACHE_TEST_PATH);
	await diskCache.set("hash-one", "framed text one");
	await diskCache.flush();
	const reloadedCache = createFileCache(CACHE_TEST_PATH);
	assert.equal(await reloadedCache.get("hash-one"), "framed text one", "cache must survive a fresh instance");
	console.log("persistent cache: PASS");

	let active = 0;
	let maxActive = 0;
	const parallelMessages = [
		{
			role: "user",
			content: [1, 2, 3].map((n) => ({
				type: "media",
				media: { source: { type: "base64", data: Buffer.from([n]).toString("base64"), mediaType: "image/png" } },
			})),
		},
	];
	const parallelCount = await transformMessages(parallelMessages, {
		cache: new Map(),
		analyze: async () => {
			active += 1;
			maxActive = Math.max(maxActive, active);
			await new Promise((resolve) => setTimeout(resolve, 40));
			active -= 1;
			return { text: "parallel", labels: [] };
		},
	});
	assert.equal(parallelCount, 3, "all images should be replaced");
	assert.ok(maxActive > 1, `images should be analyzed in parallel (peak ${maxActive})`);
	console.log(`parallel images: PASS (peak ${maxActive})`);

	const hooks = {};
	const fakeContext = (models, options = {}) => ({
		options,
		model: { list: async () => ({ location: { directory: "/tmp" }, data: models }) },
		session: {
			hook: async (name, callback) => {
				hooks[name] = callback;
			},
		},
	});

	await plugin.setup(fakeContext([{ providerID: "openai", id: "vision-model", capabilities: { input: ["text", "image"] } }]));
	const skipped = [
		{
			role: "user",
			content: [{ type: "media", media: { source: { type: "base64", data: bytes.toString("base64"), mediaType: "image/png" } } }],
		},
	];
	await hooks.context({ model: { providerID: "openai", id: "vision-model" }, messages: skipped });
	assert.equal(skipped[0].content[0].type, "media", "image-capable models must pass through unchanged in text-only mode");
	console.log("image-capable skip (text-only mode): PASS");

	await plugin.setup(
		fakeContext([{ providerID: "openai", id: "vision-model", capabilities: { input: ["text", "image"] } }], { mode: "all" }),
	);
	const forced = [
		{
			role: "user",
			content: [{ type: "media", media: { source: { type: "base64", data: "AAAA", mediaType: "image/png" } } }],
		},
	];
	await hooks.context({ model: { providerID: "openai", id: "vision-model" }, messages: forced });
	assert.equal(forced[0].content[0].type, "text", "all mode must OCR images for image-capable models too");
	console.log("image-capable transform (all mode): PASS");

	await plugin.setup(fakeContext([{ providerID: "text", id: "text-only", capabilities: { input: ["text"] } }]));
	const transformed = [
		{
			role: "user",
			content: [{ type: "media", media: { source: { type: "base64", data: "AAAA", mediaType: "image/png" } } }],
		},
	];
	await hooks.context({ model: { providerID: "text", id: "text-only" }, messages: transformed });
	assert.equal(transformed[0].content[0].type, "text", "text-only models should receive text");
	console.log("text-only hook (wrapped model.list shape): PASS");

	const breakingContext = {
		options: {},
		model: { list: async () => { throw new Error("API changed"); } },
		session: { hook: async (name, callback) => { hooks[name] = callback; } },
	};
	await plugin.setup(breakingContext);
	await assert.doesNotReject(
		hooks.context({ model: { providerID: "text", id: "text-only" }, messages: [{ role: "user", content: [] }] }),
	);
	console.log("hook never throws: PASS");

	await fs.rm(IMAGE_PATH, { force: true });
	await fs.rm(CACHE_TEST_PATH, { force: true });
	console.log("ALL TESTS PASSED");
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});

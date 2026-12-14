import { JSDOM } from "jsdom";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// Get homepage data
const html = await (await fetch("https://www.youtube.com/", { headers: { "accept-language": "en-US,en;q=0.9", "user-agent": UA } })).text();
const vdMatch = html.match(/"VISITOR_DATA"\s*:\s*"([^"]+)"/);
const vd = vdMatch?.[1];
const keyMatch = html.match(/INNERTUBE_API_KEY["']?\s*:\s*["']([^"']+)[\s*]/);
const cverMatch = html.match(/INNERTUBE_CLIENT_VERSION["']?\s*:\s*["']([^"']+)[\s*]/);
const key = keyMatch?.[1];
const cver = cverMatch?.[1];

if (!vd || !key || !cver) throw new Error("Missing homepage data");
console.log("Got homepage data");

// Get challenge from att/get
const r = await fetch(`https://www.youtube.com/youtubei/v1/att/get?prettyPrint=false&key=${key}`, {
  method: "POST",
  headers: { "Content-Type": "application/json", "user-agent": UA },
  body: JSON.stringify({ context: { client: { clientName: "WEB", clientVersion: cver, hl: "en", gl: "US", visitorData: vd } }, requestType: "CREATE" }),
});
const data = await r.json();
const bgd = data.botguardData;
const iu = bgd.interpreterSafeUrl;
const iurl = "https:" + iu.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
const program = bgd.program;

console.log("Got interpreter URL and program");

// Fetch interpreter JS
const jsText = await (await fetch(iurl, { headers: { "user-agent": UA } })).text();
console.log("Interpreter len:", jsText.length);

// Create JSDOM with full browser-like setup
const dom = new JSDOM("", { url: "https://www.youtube.com/", userAgent: UA, pretendToBeVisual: true });
const win = /** @type {any} */ (dom.window);

// Set up global context for the interpreter
Object.assign(globalThis, { window: win, document: win.document, location: win.location, origin: win.origin });
if (!globalThis.navigator) Object.defineProperty(globalThis, "navigator", { value: win.navigator });

// Mock canvas getContext to prevent Not-implemented crashes
const mockCtx = new Proxy({}, { get() { return typeof arguments[0] === "string" ? () => {} : undefined; } });
try { win.HTMLCanvasElement.prototype.getContext = () => mockCtx; } catch {}

// Execute interpreter via eval on the window object
console.log("Executing interpreter...");
try { win.eval(jsText); } catch(e) { console.error("Eval error:", e.message); throw e; }

// Check what's on the window now
const allKeys = Object.keys(win).filter(k => !/^_/.test(k) && !/^on/.test(k) && !/^(?:StyleSheet|CSS|XPath|Media)$/.test(k));
console.log("New keys after eval (first 30):", allKeys.slice(0, 30).join(", "));

// Look for trayride or any function with .a property
for (const k of allKeys) {
  try { const v = win[k]; if (v && typeof v === "object" && typeof v.a === "function") { console.log("FOUND VM global:", k); break; } } catch {}
}

// Also check globalThis
const gtKeys = Object.keys(globalThis).filter(k => !/^_/.test(k) && !/^on/.test(k));
for (const k of gtKeys) {
  try { const v = globalThis[k]; if (v && typeof v === "object" && typeof v.a === "function") { console.log("FOUND VM global in globalThis:", k); break; } } catch {}
}

// List ALL non-internal keys from both sources
console.log("\nAll non-internal keys on win (sample):", allKeys.slice(0, 150).join(", "));
console.log("\n=== Done ===");
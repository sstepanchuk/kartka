// rt.js: the runtime inlined into every agent page by kartka-core (ARCHITECTURE 3.4, 6). Gives `kartka.use(...)`
// and turns calls into bridge messages to the shell. The modules live in src/rt/.

import { installImageProxy, readImageMap } from "./rt/images.ts";
import { startRuntime } from "./rt/runtime.ts";

// Before any page script: the version's signed outside image URLs, from our own tag (ARCHITECTURE 9.9 step 6).
const images = readImageMap(document.currentScript);
if (images !== null) installImageProxy(images);

// At top level there is no shell to talk to; the page runs without data.
startRuntime(window.parent === window ? null : window.parent);

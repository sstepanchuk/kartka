// The setup file of an offline rehearsal run (vitest.config.ts here): before a test file loads, both DO classes get
// the item's migration lists. The run ends with the file, so nothing is undone.
import { activeItem } from "./active.ts";
import { SHIPPED, install } from "./install.ts";
import { listsFor } from "./item.ts";

install(listsFor(activeItem(), SHIPPED));

import { rmSync } from "node:fs"

// Removes the last build, so a file deleted from src cannot linger in what gets published.
rmSync(new URL("../dist", import.meta.url), { recursive: true, force: true })

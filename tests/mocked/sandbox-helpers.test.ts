import { CodeInterpreter } from "../../src/dots/sandbox/codeInterpreter.js";
import type { ExecCallable } from "../../src/dots/sandbox/exec.js";

describe("sandbox helpers", () => {
    it("CodeInterpreter rejects blank code", async () => {
        const exec = Object.assign(async () => {
            throw new Error("unused");
        }, {
            run: async () => {
                throw new Error("unused");
            },
            start: async () => {
                throw new Error("unused");
            },
        }) as ExecCallable;
        const ci = new CodeInterpreter(exec);
        await expect(ci.run("   ")).rejects.toThrow(/empty/);
    });
});

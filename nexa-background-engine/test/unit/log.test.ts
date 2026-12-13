import { describe, it, expect, vi } from "vitest";
import { makeLogger } from "../../src/lib/log";

describe("makeLogger", () => {
  it("emits structured JSON lines at or above the configured level", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const logger = makeLogger({ SERVICE_NAME: "svc", ENVIRONMENT: "dev" }, "warn");

    logger.debug("d"); // filtered
    logger.info("i"); // filtered
    logger.warn("w", { traceId: "t1" });
    logger.error("e");

    expect(spy).toHaveBeenCalledTimes(2);

    const first = JSON.parse(spy.mock.calls[0][0] as string);
    expect(first.level).toBe("warn");
    expect(first.service).toBe("svc");
    expect(first.environment).toBe("dev");
    expect(first.msg).toBe("w");
    expect(first.traceId).toBe("t1");

    const second = JSON.parse(spy.mock.calls[1][0] as string);
    expect(second.level).toBe("error");

    spy.mockRestore();
  });
});

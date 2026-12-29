import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  applyLxcGuestResources,
  applyQemuGuestResources,
  guestResourceOptsFromBlock,
  noRebootFromFlags,
  parseGuestCpuType,
  parseGuestResourceSizing,
  rebootRequestedFromFlags,
  resolveRebootAfterResourceApply,
} from "hdc/clump/infrastructure/proxmox/lib/proxmox-guest-resources.mjs";
import * as pveHttp from "hdc/clump/infrastructure/proxmox/lib/pve-http.mjs";

const apiOpts = {
  apiBase: "https://pve.test:8006",
  authorization: "PVEAPIToken=x",
  rejectUnauthorized: true,
  node: "hypervisor-a",
  vmid: 200,
  memoryMb: 4096,
  cores: 4,
};

describe("proxmox-guest-resources", () => {
  describe("parseGuestResourceSizing", () => {
    it("returns sizing when memory_mb and cores are valid", () => {
      expect(parseGuestResourceSizing({ memory_mb: 2048, cores: 2 })).toEqual({
        memoryMb: 2048,
        cores: 2,
      });
    });

    it("returns null when fields missing", () => {
      expect(parseGuestResourceSizing({ memory_mb: 2048 })).toBeNull();
      expect(parseGuestResourceSizing(null)).toBeNull();
    });
  });

  describe("parseGuestCpuType", () => {
    it("accepts host and rejects junk", () => {
      expect(parseGuestCpuType({ cpu: "host" })).toBe("host");
      expect(parseGuestCpuType({ cpu: "x86-64-v2" })).toBe("x86-64-v2");
      expect(parseGuestCpuType({ cpu: "not a type" })).toBeUndefined();
      expect(parseGuestCpuType({ memory_mb: 4096, cores: 4 })).toBeUndefined();
    });
  });

  describe("guestResourceOptsFromBlock", () => {
    it("includes reboot when flag set", () => {
      const opts = guestResourceOptsFromBlock({ memory_mb: 1024, cores: 1 }, { reboot: "1" });
      expect(opts).toEqual({ memoryMb: 1024, cores: 1, reboot: true });
    });

    it("includes cpu when qemu block sets it", () => {
      const opts = guestResourceOptsFromBlock(
        { memory_mb: 1024, cores: 1, cpu: "host" },
        {},
      );
      expect(opts?.cpu).toBe("host");
    });
  });

  describe("rebootRequestedFromFlags", () => {
    it("detects --reboot", () => {
      expect(rebootRequestedFromFlags({ reboot: "1" })).toBe(true);
      expect(rebootRequestedFromFlags({})).toBe(false);
    });
  });

  describe("applyQemuGuestResources", () => {
    beforeEach(() => {
      vi.spyOn(pveHttp, "pveJsonRequest");
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("skips PUT when memory and cores already match", async () => {
      vi.mocked(pveHttp.pveJsonRequest).mockImplementation(async (method, _base, path) => {
        if (method === "GET" && path.endsWith("/config")) {
          return { data: { memory: 4096, cores: 4 } };
        }
        if (method === "GET" && path.endsWith("/status/current")) {
          return { data: { status: "stopped" } };
        }
        return {};
      });

      const result = await applyQemuGuestResources(apiOpts);
      expect(result.changed).toBe(false);
      expect(pveHttp.pveJsonRequest).not.toHaveBeenCalledWith("PUT", expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything());
    });

    it("PUTs memory and cores when different", async () => {
      vi.mocked(pveHttp.pveJsonRequest).mockImplementation(async (method, _base, path) => {
        if (method === "GET" && path.endsWith("/config")) {
          return { data: { memory: 2048, cores: 2 } };
        }
        if (method === "GET" && path.endsWith("/status/current")) {
          return { data: { status: "stopped" } };
        }
        return {};
      });

      const result = await applyQemuGuestResources(apiOpts);
      expect(result.changed).toBe(true);
      expect(pveHttp.pveJsonRequest).toHaveBeenCalledWith(
        "PUT",
        apiOpts.apiBase,
        "/nodes/hypervisor-a/qemu/200/config",
        apiOpts.authorization,
        true,
        expect.stringContaining("memory=4096"),
      );
    });

    it("PUTs cpu and stop/starts running guest when CPU type changes", async () => {
      vi.mocked(pveHttp.pveJsonRequest).mockImplementation(async (method, _base, path) => {
        if (method === "GET" && path.endsWith("/config")) {
          return { data: { memory: 4096, cores: 4 } };
        }
        if (method === "GET" && path.endsWith("/status/current")) {
          return { data: { status: "running" } };
        }
        if (method === "POST" && path.endsWith("/status/stop")) {
          return { data: "UPID:hypervisor-a:0003:stop" };
        }
        if (method === "POST" && path.endsWith("/status/start")) {
          return { data: "UPID:hypervisor-a:0004:start" };
        }
        return {};
      });
      vi.spyOn(pveHttp, "waitForPveTask").mockResolvedValue(undefined);

      const result = await applyQemuGuestResources({
        ...apiOpts,
        cpu: "host",
        rebootOnChange: true,
      });
      expect(result.changed).toBe(true);
      expect(pveHttp.pveJsonRequest).toHaveBeenCalledWith(
        "PUT",
        apiOpts.apiBase,
        "/nodes/hypervisor-a/qemu/200/config",
        apiOpts.authorization,
        true,
        expect.stringContaining("cpu=host"),
      );
      expect(pveHttp.pveJsonRequest).toHaveBeenCalledWith(
        "POST",
        apiOpts.apiBase,
        "/nodes/hypervisor-a/qemu/200/status/stop",
        apiOpts.authorization,
        true,
        expect.anything(),
      );
      expect(pveHttp.pveJsonRequest).toHaveBeenCalledWith(
        "POST",
        apiOpts.apiBase,
        "/nodes/hypervisor-a/qemu/200/status/start",
        apiOpts.authorization,
        true,
        expect.anything(),
      );
    });

    it("reboots running guest when rebootOnChange and sizing changed", async () => {
      vi.mocked(pveHttp.pveJsonRequest).mockImplementation(async (method, _base, path) => {
        if (method === "GET" && path.endsWith("/config")) {
          return { data: { memory: 2048, cores: 2 } };
        }
        if (method === "GET" && path.endsWith("/status/current")) {
          return { data: { status: "running" } };
        }
        if (method === "POST" && path.endsWith("/status/reboot")) {
          return { data: "UPID:hypervisor-a:0002:reboot" };
        }
        return {};
      });
      vi.spyOn(pveHttp, "waitForPveTask").mockResolvedValue(undefined);

      await applyQemuGuestResources({ ...apiOpts, rebootOnChange: true });
      expect(pveHttp.pveJsonRequest).toHaveBeenCalledWith(
        "POST",
        apiOpts.apiBase,
        "/nodes/hypervisor-a/qemu/200/status/reboot",
        apiOpts.authorization,
        true,
        expect.anything(),
      );
    });
  });

  describe("resolveRebootAfterResourceApply", () => {
    it("honors --no-reboot over rebootOnChange", () => {
      expect(resolveRebootAfterResourceApply({ "no-reboot": "1" }, true)).toBe(false);
      expect(noRebootFromFlags({ "no-reboot": "1" })).toBe(true);
    });

    it("reboots on change when not disabled", () => {
      expect(resolveRebootAfterResourceApply({}, true)).toBe(true);
      expect(resolveRebootAfterResourceApply({ reboot: "1" }, false)).toBe(true);
    });
  });

  describe("applyLxcGuestResources", () => {
    beforeEach(() => {
      vi.spyOn(pveHttp, "pveJsonRequest");
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("writes config once on a running CT and reads back stored config and maxmem", async () => {
      const state = {
        memory: 512,
        cores: 1,
        status: "running",
        mem: 200 * 1024 * 1024,
        maxmem: 512 * 1024 * 1024,
      };
      /** @type {{ method: string, path: string, body?: string }[]} */
      const calls = [];
      vi.mocked(pveHttp.pveJsonRequest).mockImplementation(async (method, _base, path, _auth, _reject, formBody) => {
        calls.push({ method, path, body: formBody });
        if (method === "GET" && path.endsWith("/config")) {
          return { data: { memory: state.memory, cores: state.cores } };
        }
        if (method === "GET" && path.endsWith("/pending")) {
          return { data: [] };
        }
        if (method === "GET" && path.endsWith("/status/current")) {
          return { data: { status: state.status, mem: state.mem, maxmem: state.maxmem } };
        }
        if (method === "PUT" && path.endsWith("/config")) {
          const params = new URLSearchParams(formBody ?? "");
          if (params.has("memory")) state.memory = Number(params.get("memory"));
          if (params.has("cores")) state.cores = Number(params.get("cores"));
          state.maxmem = state.memory * 1024 * 1024;
          return { data: null };
        }
        return {};
      });

      const result = await applyLxcGuestResources({
        ...apiOpts,
        readbackAttempts: 3,
        readbackDelayMs: 0,
      });

      const configWrites = calls.filter((c) => c.method === "PUT" && c.path.endsWith("/config"));
      const powerCalls = calls.filter(
        (c) =>
          c.method === "POST" &&
          (c.path.endsWith("/status/stop") ||
            c.path.endsWith("/status/shutdown") ||
            c.path.endsWith("/status/start") ||
            c.path.endsWith("/status/reboot")),
      );
      const putIndex = calls.findIndex((c) => c.method === "PUT" && c.path.endsWith("/config"));
      const readback = calls.slice(putIndex + 1);

      expect(result.changed).toBe(true);
      expect(result.live).toBe(true);
      expect(configWrites).toHaveLength(1);
      expect(configWrites[0].path).toBe("/nodes/hypervisor-a/lxc/200/config");
      expect(configWrites[0].body).toContain("memory=4096");
      expect(configWrites[0].body).toContain("cores=4");
      expect(powerCalls).toEqual([]);
      expect(putIndex).toBeGreaterThanOrEqual(0);
      expect(readback.some((c) => c.method === "GET" && c.path.endsWith("/config"))).toBe(true);
      expect(readback.some((c) => c.method === "GET" && c.path.endsWith("/pending"))).toBe(true);
      expect(readback.some((c) => c.method === "GET" && c.path.endsWith("/status/current"))).toBe(true);
      expect(state.memory).toBe(4096);
      expect(state.cores).toBe(4);
      expect(state.status).toBe("running");
      expect(state.maxmem).toBe(4096 * 1024 * 1024);
    });
  });
});

import { describe, it, expect } from "vitest";
import { siteHardware, MAX_DEVICES_LIMIT } from "../site-hardware.js";
import { DattoRateLimitedError } from "../rate-limit.js";
import { deviceListView, dropEmptyUdfs, hiddenUdfKeys, redactUdfs, HIDDEN } from "../udf-redact.js";

function devices(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    uid: `uid-${i}`,
    hostname: `HOST-${String(n - i).padStart(3, "0")}`, // reverse order, so sorting is visible
    deviceType: { category: "Laptop" },
    online: i % 2 === 0,
  }));
}

function audit(uid: string) {
  return {
    systemInfo: { manufacturer: "HP", model: `Model ${uid}` },
    bios: { serialNumber: `SN-${uid}` },
  };
}

function clock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}

describe("siteHardware", () => {
  it("returns manufacturer, model and serial, sorted by hostname", async () => {
    const c = clock();
    const r = await siteHardware("site-1", { listDevices: async () => devices(3), audit: async (u) => audit(u), ...c });
    expect(r.totalDevices).toBe(3);
    expect(r.devices.map((d) => d.hostname)).toEqual(["HOST-001", "HOST-002", "HOST-003"]);
    expect(r.devices[0]).toMatchObject({ manufacturer: "HP", model: "Model uid-2", serialNumber: "SN-uid-2", deviceType: "Laptop" });
    expect(r.nextOffset).toBeUndefined();
  });

  it("pages with max and offset", async () => {
    const c = clock();
    const deps = { listDevices: async () => devices(5), audit: async (u: string) => audit(u), ...c };
    const first = await siteHardware("s", deps, { max: 2 });
    expect(first.returned).toBe(2);
    expect(first.nextOffset).toBe(2);
    const second = await siteHardware("s", deps, { offset: first.nextOffset, max: 10 });
    expect(second.devices.map((d) => d.hostname)).toEqual(["HOST-003", "HOST-004", "HOST-005"]);
    expect(second.nextOffset).toBeUndefined();
  });

  it("caps max at the limit", async () => {
    const c = clock();
    const r = await siteHardware(
      "s",
      { listDevices: async () => devices(MAX_DEVICES_LIMIT + 20), audit: async (u) => audit(u), ...c },
      { max: 1000, budgetMs: 1e9 }
    );
    expect(r.returned).toBe(MAX_DEVICES_LIMIT);
  });

  it("paces the audits and stops at the time budget with nextOffset", async () => {
    const c = clock();
    let calls = 0;
    const r = await siteHardware(
      "s",
      { listDevices: async () => devices(10), audit: async (u) => (calls++, audit(u)), ...c },
      { gapMs: 500, budgetMs: 2000 }
    );
    expect(calls).toBe(4); // t=0, 500, 1000, 1500; the next would pass 2000
    expect(r.nextOffset).toBe(4);
    expect(r.notes?.join(" ")).toMatch(/time limit/);
  });

  it("stops at once on a rate limit and never retries", async () => {
    const c = clock();
    let calls = 0;
    const r = await siteHardware(
      "s",
      {
        listDevices: async () => devices(5),
        audit: async (u) => {
          calls++;
          if (calls === 2) throw new DattoRateLimitedError("/v2/audit/device", 30);
          return audit(u);
        },
        ...c,
      }
    );
    expect(calls).toBe(2);
    expect(r.returned).toBe(1);
    expect(r.nextOffset).toBe(1);
    expect(r.notes?.join(" ")).toMatch(/HTTP 429.*Try again in 30 s/);
    // Machine-readable, so the tool can return a rate-limit error with the partial rows.
    expect(r.rateLimited?.retryAfterSeconds).toBe(30);
    expect(r.rateLimited?.message).toMatch(/429/);
  });

  it("says so when the site has more devices than the list limit", async () => {
    const c = clock();
    const r = await siteHardware(
      "s",
      { listDevices: async () => devices(5), audit: async (u) => audit(u), ...c },
      { listLimit: 3 }
    );
    expect(r.totalDevices).toBe(3);
    expect(r.listTruncated).toBe(true);
    expect(r.notes?.join(" ")).toMatch(/more than 3 devices.*incomplete/);
    const full = await siteHardware("s", { listDevices: async () => devices(3), audit: async (u) => audit(u), ...c }, { listLimit: 3 });
    expect(full.listTruncated).toBeUndefined();
    expect(full.rateLimited).toBeUndefined();
  });

  it("reports other errors per device and carries on; notes devices with no manufacturer", async () => {
    const c = clock();
    const r = await siteHardware(
      "s",
      {
        listDevices: async () => devices(3),
        audit: async (u) => {
          if (u === "uid-1") throw new Error("audit not found");
          if (u === "uid-0") return { systemInfo: {} };
          return audit(u);
        },
        ...c,
      }
    );
    expect(r.returned).toBe(3);
    expect(r.devices.find((d) => d.deviceUid === "uid-1")?.error).toBe("audit not found");
    expect(r.devices.find((d) => d.deviceUid === "uid-0")?.manufacturer).toBeNull();
    expect(r.notes?.join(" ")).toMatch(/1 device\(s\) report no manufacturer/);
  });
});

describe("hidden UDFs", () => {
  it("reads DATTO_HIDDEN_UDFS: numbers or udfN, commas or spaces, 1-300 only", () => {
    expect([...hiddenUdfKeys({ DATTO_HIDDEN_UDFS: "3, udf4 28;x 0 301" })].sort()).toEqual(["udf28", "udf3", "udf4"]);
    expect(hiddenUdfKeys({}).size).toBe(0);
  });

  it("hides listed UDFs that have a value, in a device and in a list, without changing the input", () => {
    const device = { hostname: "A", udf: { udf3: "KEY-1", udf4: null, udf5: "keep", udf28: "pw" } };
    const keys = hiddenUdfKeys({ DATTO_HIDDEN_UDFS: "3,4,28" });
    const one = redactUdfs(device, keys);
    expect(one.udf).toEqual({ udf3: HIDDEN, udf4: null, udf5: "keep", udf28: HIDDEN });
    expect(device.udf.udf3).toBe("KEY-1");
    const list = redactUdfs([device, { hostname: "B" }], keys);
    expect((list[0] as typeof device).udf.udf28).toBe(HIDDEN);
    expect(list[1]).toEqual({ hostname: "B" });
  });

  it("changes nothing when no UDFs are listed", () => {
    const device = { udf: { udf3: "KEY-1" } };
    expect(redactUdfs(device, new Set())).toBe(device);
  });
});

describe("empty UDFs in device lists", () => {
  it("leaves out null, undefined and empty UDFs and keeps the rest, without changing the input", () => {
    const device = { hostname: "A", udf: { udf1: null, udf2: "v5.1", udf3: "", udf4: undefined, udf30: "SN1" } };
    const out = dropEmptyUdfs([device, { hostname: "B" }]);
    expect(out[0]).toEqual({ hostname: "A", udf: { udf2: "v5.1", udf30: "SN1" } });
    expect(out[1]).toEqual({ hostname: "B" });
    expect(device.udf.udf1).toBeNull();
  });

  it("hides secret UDFs before trimming, and a device with no UDF values keeps an empty udf object", () => {
    const keys = hiddenUdfKeys({ DATTO_HIDDEN_UDFS: "3" });
    const view = deviceListView({ count: 2, devices: [{ udf: { udf3: "KEY", udf5: null } }, { udf: { udf3: null } }] }, keys);
    expect(view.devices).toEqual([{ udf: { udf3: HIDDEN } }, { udf: {} }]);
  });

  it("makes a typical device about ten times smaller", () => {
    const udf: Record<string, string | null> = {};
    for (let i = 1; i <= 300; i++) udf["udf" + i] = i === 2 ? "v5.1" : null;
    const device = { hostname: "A", udf };
    expect(JSON.stringify(dropEmptyUdfs(device), null, 2).length * 10).toBeLessThan(JSON.stringify(device, null, 2).length);
  });
});

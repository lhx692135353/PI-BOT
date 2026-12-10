import assert from "node:assert/strict";
import test from "node:test";
import { Hub, type DeviceConnection } from "../src/hub.js";
import type { Row, Tx } from "../src/db.js";
import { browserTestOriginInMessage, browserTestRouting, electronTestRouting, resolveTaskTarget } from "../src/targets.js";

test("the user-provided URL authorizes only its exact origin", () => {
  const origin = "https://staging.example.test";
  assert.equal(browserTestOriginInMessage("测一下 [注册](https://staging.example.test/register)。", origin), true);
  assert.equal(browserTestOriginInMessage("测试 http://[::1]:3000/hello", "http://[::1]:3000"), true);
  assert.equal(browserTestOriginInMessage("测试 https://staging.example.test:8443/a", origin), false);
  assert.equal(browserTestOriginInMessage("测试 https://other.test/?redirect=https://staging.example.test", origin), false);
  assert.equal(browserTestOriginInMessage("测试 https://staging.example.test@other.test/a", origin), false);
});

test("browser routing chooses an eligible computer with unified browser capability and pins its destination", async () => {
  const user = "owner";
  const first = { device_id: "11111111-1111-4111-8111-111111111111", label: "Work Mac" };
  const second = { device_id: "22222222-2222-4222-8222-222222222222", label: "Home PC" };
  const lan = "https://test.example";
  const loopback = "http://localhost:3000";
  const hub = new Hub();
  const attach = ({ device_id }: typeof first) => {
    const conn: DeviceConnection = {
      userId: user, deviceId: device_id, capabilities: ["browser"], close() {}, send() {},
    };
    hub.attach(conn);
    return conn;
  };
  const tx = {
    rows: async () => [first, second],
    one: async (query: string) => query.includes("SELECT source_device_id") ? undefined : { exists: true },
  } as unknown as Tx;
  const route = (source: Row, origin = lan, deviceId?: string, resources?: {target: string}[]) =>
    browserTestRouting(tx, undefined, hub, user, source, { browser_test_origin: origin, device_id: deviceId, resources, requirements: ["browser"] });
  const current = attach(first);
  await assert.rejects(route({}), /请确认测试所在的电脑节点/);
  attach(second);
  await assert.rejects(route({}), /请确认测试所在的电脑节点/);
  const pinned = await route({ source_device_id: first.device_id }, loopback, first.device_id);
  assert.equal(pinned.execution, "device");
  assert.equal(pinned.device_id, first.device_id);
  assert.deepEqual(pinned.requirements, ["browser"]);
  assert.equal((await route({}, loopback, undefined, [{target: `device:${second.device_id}`}])).device_id, second.device_id);
  hub.detach(current);
  await assert.rejects(route({ source_device_id: first.device_id }, loopback), /请确认测试所在的电脑节点/);
  await assert.rejects(resolveTaskTarget(tx, undefined, hub, user, "tester", pinned), /电脑已离线/);
});

test("Electron routing pins local targets and checks shell capability on the unified node", async () => {
  const a = { device_id: "11111111-1111-4111-8111-111111111111", label: "Mac" };
  const b = { device_id: "22222222-2222-4222-8222-222222222222", label: "Windows" };
  const user = "owner";
  const hub = new Hub();
  const tx = { rows: async () => [a, b], one: async () => ({ exists: true }) } as unknown as Tx;
  const connect = (device: typeof a, withShell = true) => hub.attach({
    userId: user, deviceId: device.device_id,
    capabilities: withShell ? ["files", "shell"] : ["files"],
    send() {}, close() {},
  });
  connect(a, true);
  connect(b, false);
  const app = { electron_test: { app: "electron" as const, executable: "test-app" } };
  await assert.rejects(electronTestRouting(tx, hub, user, {}, app), /请确认应用所在的电脑/);
  const generic = await electronTestRouting(tx, hub, user, { source_device_id: b.device_id }, {...app,device_id:b.device_id});
  assert.equal(generic.device_id, b.device_id);
  const builtIn = await electronTestRouting(tx, hub, user, {}, { electron_test: { app: "pibot" },device_id:a.device_id });
  assert.equal(builtIn.device_id, a.device_id);
  assert.equal((await resolveTaskTarget(tx, undefined, hub, user, "test", builtIn)).execution, "device");
  const pinned = await electronTestRouting(tx, hub, user, {}, { ...app, resources: [{ target: `device:${a.device_id}` }] });
  assert.equal(pinned.device_id, a.device_id);
  await assert.rejects(electronTestRouting(tx, hub, user, {}, { ...app, execution: "remote" }), /用户电脑/);
  await assert.rejects(resolveTaskTarget(tx, undefined, hub, user, "test", { ...builtIn, device_id: b.device_id }), /shell/);
});

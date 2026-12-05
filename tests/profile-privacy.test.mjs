// Run: node --experimental-test-module-mocks --test tests/profile-privacy.test.mjs
import assert from "node:assert/strict";
import { mock, test } from "node:test";

// Exercise the actual helpers without any Firestore account or network.
mock.module("firebase/firestore", {
  namedExports: {
    collection() {}, getDoc() {}, getDocs() {}, limit() {}, orderBy() {},
    query() {}, setDoc() {}, addDoc() {}, deleteDoc() {}, where() {},
    doc: (_db, ...path) => path.join("/"),
    serverTimestamp: () => "server-time",
    runTransaction: (db, fn) => db.run(fn),
  },
});

const { loadOrCreatePublicProfileSettings, syncPublicLibraryToFirestore } = await import("../lib/share.ts");

const library = [{
  id: "demo-game", title: "Juego de prueba", platform: "PC", format: "Digital",
  status: "Pendiente", progress: 10, hours: 8, priority: "Media",
  series: "", nextGoal: "", notes: "Nota ficticia", coverUrl: "", genre: "",
  developer: "", releaseYear: 2020, description: "", rating: 0, startedAt: "",
  finishedAt: "", sessions: [], updatedAt: "2026-01-01",
}];
const mockStore = ({ profile, failure } = {}) => {
  const writes = [];
  const store = {
    run: fn => fn({
      get: async ref => {
        assert.equal(ref, "publicProfiles/demo");
        if (failure) throw failure;
        return { exists: () => Boolean(profile), data: () => profile };
      },
      set: (ref, data) => writes.push({ op: "set", ref, data }),
      update: (ref, data) => writes.push({ op: "update", ref, data }),
    }),
  };
  return { store, writes };
};

test("failed reads never create or sync a profile", async () => {
  const failure = new Error("simulated transient read error");
  const { store, writes } = mockStore({ failure });
  await assert.rejects(loadOrCreatePublicProfileSettings(store, "demo", "Gamer", library), failure);
  await assert.rejects(syncPublicLibraryToFirestore(store, "demo", library), failure);
  assert.deepEqual(writes, []);
});

test("existing private profiles stay private, including profiles predating the explicit marker", async () => {
  for (const marker of [true, undefined]) {
    const profile = { isPublic: false, visibilityExplicit: marker, handle: "Perfil privado", settings: { hideHours: true } };
    const { store, writes } = mockStore({ profile });
    const settings = await loadOrCreatePublicProfileSettings(store, "demo", "Gamer", library);
    assert.equal(settings.isPublic, false);
    assert.equal(settings.hideHours, true);
    await syncPublicLibraryToFirestore(store, "demo", library);
    assert.deepEqual(writes, []);
  }
});

test("only verified first-time initialization creates the default public profile", async () => {
  const { store, writes } = mockStore();
  await syncPublicLibraryToFirestore(store, "demo", library);
  assert.deepEqual(writes, []);
  const settings = await loadOrCreatePublicProfileSettings(store, "demo", "Nuevo perfil", library);
  assert.equal(settings.isPublic, true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].op, "set");
  assert.equal(writes[0].data.isPublic, true);
  assert.equal(writes[0].data.handle, "Nuevo perfil");
});

test("refreshing a public library preserves the current stored privacy flags", async () => {
  const profile = { isPublic: true, visibilityExplicit: true, handle: "Perfil público", settings: { hideHours: true } };
  const { store, writes } = mockStore({ profile });
  const settings = await loadOrCreatePublicProfileSettings(store, "demo", "Gamer", library);
  assert.equal(settings.isPublic, true);
  assert.deepEqual(writes, []);
  await syncPublicLibraryToFirestore(store, "demo", library);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].op, "update");
  assert.deepEqual(Object.keys(writes[0].data).sort(), ["games", "stats", "timestamp", "updatedAt"]);
  assert.equal(writes[0].data.stats.hours, 0);
  assert.equal(writes[0].data.games[0].hours, 0);
});

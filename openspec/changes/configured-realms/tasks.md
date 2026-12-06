## 1. Router and gates

- [x] 1.1 Add `ERROR_NO_SUCH_REALM = 'wamp.error.no_such_realm'` to `errorCodes` in `lib/realm_error.ts`.
- [x] 1.2 Add `Router.setAllowedRealms(names: string[] | undefined)`; `getRealm()` refuses a realm that does not exist yet and is not listed with a `RealmError` carrying `ERROR_NO_SUCH_REALM`. Existing realms are always served.
- [x] 1.3 WAMP gate: a `HELLO` (anonymous or after authentication) whose realm cannot be opened gets `ABORT` with `wamp.error.no_such_realm`.
- [x] 1.4 MQTT gate: a `CONNECT` whose realm cannot be opened gets `CONNACK` return code 5.
- [x] 1.5 Hyper gate: a `LOGIN` whose realm cannot be opened gets an error reply with `ERROR_NO_SUCH_REALM`.
- [x] 1.6 Tests: a router with a list refuses an unlisted realm on each gate and serves a listed one; a router without a list still creates realms on demand; an invalid realm name is refused, not left unanswered. — Done: `test/82.configured_realms.ts`, including the hyper error code, an authenticated WAMP login, and an MQTT `user@realm` whose realm contains `_` (the MQTT user name pattern now accepts `_`, which realm names allow).

## 2. Masterfree config and nodes

- [x] 2.1 `Config.getRealms(): string[]` with validation (required, non-empty array of valid names, no `sys`, no duplicates).
- [x] 2.2 `startSyncNode` and `startKvNode` read the list and refuse to start without one; the KV node applies it (plus `sys`). Entry nodes take no config: `startEntryNode` starts with only `sys` allowed, `StageOneTask.listenEntry` sends the list in `INIT_ENTRY_ACCEPTED.realms`, and `NetEngineMill` serves the union of the lists its sync nodes report.
- [x] 2.3 `bin/masterfree/entry.ts` stays on env vars only and logs the realms it serves once initialized; `supervisor/masterfree.supervisord.ini` passes no `CONFIG` to the entries.
- [x] 2.4 `supervisor/config.json` lists its realms; `supervisor/README.md` documents `realms`.
- [x] 2.5 Tests: config validation; sync and KV nodes without a list do not start; an entry serves only `sys` until a sync node reports the realms, then the union of the reported lists; a KV node with a list refuses an unlisted realm; `foxctl` against it reports the refusal on stderr and exits 1 (closes `foxctl` task 8.7). — Done: config validation and the entry node in `test/82.configured_realms.ts`; the KV node and `foxctl` in `test/92.foxctl.ts` 8.7.

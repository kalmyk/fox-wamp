# Spec Delta

## ADDED Requirements

### Requirement: Configured application realms
The masterfree cluster config SHALL list the application realms in a top-level `realms` array. Entry nodes and KV nodes SHALL serve only those realms and the intra-cluster `sys` realm, and SHALL refuse a login to any other realm instead of creating it. The single-process routers SHALL NOT read such a list and SHALL keep creating realms on demand.

#### Scenario: Unlisted realm refused
- **WHEN** the config lists `["app"]` and a client logs into realm `ap` on an entry node
- **THEN** the login SHALL be refused with `wamp.error.no_such_realm` (WAMP `ABORT`, hyper error reply) or `CONNACK` return code 5 (MQTT)
- **AND** no realm `ap` SHALL be created

#### Scenario: Listed realm served
- **WHEN** the config lists `["app"]` and a client logs into realm `app`
- **THEN** the login SHALL succeed

#### Scenario: Admin tool on an unlisted realm
- **WHEN** `foxctl --realm ap kv list` runs against a KV node whose config lists `["app"]`
- **THEN** it SHALL print the refusal on stderr and exit 1

#### Scenario: Invalid list stops the node
- **WHEN** `realms` is missing or empty, is not an array of valid realm names, names `sys`, or repeats a name
- **THEN** a sync or KV node SHALL fail at startup, before opening a port, with a message naming the problem

#### Scenario: Single-process router
- **WHEN** a client logs into any valid realm name on a single-process router
- **THEN** that realm SHALL be created, as before

### Requirement: Entry nodes receive the realm list from sync nodes
Entry nodes SHALL NOT read the cluster config. Every sync node SHALL send the configured realms in the `realms` field of each `INIT_ENTRY_ACCEPTED` it sends to an entry. An entry SHALL serve only `sys` until it receives a list, and then SHALL serve the union of the latest list from each sync node. When the lists differ, the entry SHALL log them.

#### Scenario: Before any sync node reports
- **WHEN** an entry has started and no sync node has sent `INIT_ENTRY_ACCEPTED` yet
- **THEN** a login to any realm other than `sys` SHALL be refused

#### Scenario: Differing lists
- **WHEN** sync node S1 reports `["app"]` and S2 reports `["app", "billing"]`
- **THEN** the entry SHALL serve `app` and `billing`
- **AND** SHALL log that the lists differ

#### Scenario: A newer list replaces the older one
- **WHEN** S2 later reports `["app"]` and no other sync node lists `billing`
- **THEN** the entry SHALL refuse to open `billing` as a new realm, while a `billing` realm already open SHALL stay served

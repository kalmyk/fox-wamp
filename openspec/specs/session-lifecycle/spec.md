# session-lifecycle Specification

## Purpose

Gives every client session in distributed mode an ordered, cluster-wide start and end recorded in event history, including when the session's entry node fails, so replicated per-session state is created and released at the same point on every replica.

## Requirements

### Requirement: Session join recorded in history
When a client session joins a realm on an entry node, the entry SHALL emit `SESSION_JOIN` carrying the entry id, realm and session id through the regular segment pipeline. Sync voting SHALL assign its event id, and the event SHALL be saved to event history whether or not any consumer applies it.

#### Scenario: Join gets a voted event id
- **WHEN** a client joins realm R on entry E with session S
- **THEN** a `SESSION_JOIN{E, R, S}` event SHALL be committed to R's history with an event id assigned by sync voting

#### Scenario: Join without consumers
- **GIVEN** no KV node owns any topic in realm R
- **WHEN** a client joins realm R
- **THEN** the `SESSION_JOIN` SHALL still be committed and receive an event id

#### Scenario: Join precedes the session's events
- **WHEN** session S publishes after joining
- **THEN** every event S publishes SHALL have an event id greater than its `SESSION_JOIN` event id

### Requirement: Session leave recorded in history
When a client session disconnects normally, the entry SHALL emit `SESSION_LEAVE` carrying the entry id, realm and session id through the regular segment pipeline, committed with a sync-voted event id.

#### Scenario: Normal disconnect
- **WHEN** session S on entry E disconnects from realm R
- **THEN** a `SESSION_LEAVE{E, R, S}` event SHALL be committed to R's history
- **AND** its event id SHALL be greater than every event S published

### Requirement: Session events are not delivered to subscribers
`SESSION_JOIN` and `SESSION_LEAVE` events SHALL NOT be dispatched to client subscriptions, live or replayed.

#### Scenario: Wildcard subscriber
- **GIVEN** a client subscribed to `#` in realm R
- **WHEN** another session joins and leaves realm R
- **THEN** the subscriber SHALL receive no event for the join or the leave

### Requirement: Sync live-session set
Each sync node SHALL keep, for every entry, the set of sessions whose `SESSION_JOIN` segment has resolved and whose `SESSION_LEAVE` segment has not. A session whose `SESSION_JOIN` segment never resolves SHALL NOT be in the set.

#### Scenario: Added on resolution
- **WHEN** the segment holding `SESSION_JOIN{E, R, S}` resolves
- **THEN** every sync node that received that join SHALL include S in its set for E

#### Scenario: Removed on leave
- **WHEN** the segment holding `SESSION_LEAVE{E, R, S}` resolves
- **THEN** sync nodes SHALL remove S from their set for E

#### Scenario: Unresolved join
- **WHEN** entry E sends `SESSION_JOIN` for S but the segment holding it never resolves
- **THEN** S SHALL NOT be in any sync node's set for E

### Requirement: Entry session snapshot on sync connect
When a sync node connects to an entry, the entry SHALL send that sync node a snapshot of its currently joined sessions, and the sync node SHALL replace its set for that entry with the snapshot. While an entry is reachable, its snapshot and subsequent join/leave events are the source of truth for its sessions.

#### Scenario: Sync node restart
- **GIVEN** sync node Y restarts with no session state
- **WHEN** Y connects to entry E, which has sessions S1 and S2 joined
- **THEN** Y's set for E SHALL become {S1, S2}

### Requirement: Lost entry detection
When sync nodes lose their connection to an entry, they SHALL propose one synthetic segment on behalf of that entry holding a `SESSION_LEAVE` for every session in their sets for it. The segment SHALL be voted like a regular segment and resolve only when a quorum of sync nodes has lost the entry. A sync node that still has a live connection to the entry SHALL refuse to vote for it.

#### Scenario: Entry crash
- **GIVEN** entry E has sessions S1 and S2 joined
- **WHEN** E crashes and a quorum of sync nodes lose their connection to E
- **THEN** `SESSION_LEAVE{E, R, S1}` and `SESSION_LEAVE{E, R, S2}` SHALL be committed to history with voted event ids

#### Scenario: Single sync node loses the link
- **GIVEN** only sync node Y loses its connection to E, and its peers still see E
- **WHEN** Y proposes the synthetic leave segment
- **THEN** the peers SHALL refuse to vote and no `SESSION_LEAVE` SHALL be committed

#### Scenario: Duplicate proposals
- **WHEN** several sync nodes detect the loss of E and propose at the same time
- **THEN** exactly one synthetic leave segment for E SHALL be committed

#### Scenario: Sync sets disagree
- **GIVEN** sync node Y1's set for E is {S1, S2} and Y2's set is {S2, S3}
- **WHEN** both propose the synthetic leave segment for E
- **THEN** the committed segment SHALL hold a `SESSION_LEAVE` for each of S1, S2 and S3

### Requirement: Committed leave overrides the entry
An entry that observes a committed `SESSION_LEAVE` for one of its own sessions that is still connected locally SHALL disconnect that session. Consumers SHALL treat any event from an entry and session that comes after that session's committed `SESSION_LEAVE` in event order as not belonging to a live session.

#### Scenario: Entry returns after partition
- **GIVEN** entry E was partitioned from sync and a `SESSION_LEAVE` for its connected session S was committed
- **WHEN** E observes that committed `SESSION_LEAVE`
- **THEN** E SHALL disconnect S

#### Scenario: Leave for an unknown session
- **WHEN** an entry or consumer observes a committed `SESSION_LEAVE` for a session it does not know
- **THEN** it SHALL ignore it without error

#### Scenario: Event after leave
- **GIVEN** a committed `SESSION_LEAVE` for session S of entry E at event id L
- **WHEN** an event from (E, S) is committed with an event id greater than L
- **THEN** consumers SHALL NOT apply it as coming from a live session

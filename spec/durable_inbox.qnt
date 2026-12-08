// Formal model of src/ingest/durable-inbox/state-machine.ts (9-phase pre-queue durable inbox).
module durable_inbox {
  type Phase =
    | Reserved | AwaitingAuthority | AuthorityClaiming | Ready
    | PublicationClaimed | PublicationAttempted
    | AuthorityRejected | Abandoned | DeletionClaimed
  type ClaimKind = NoClaim | AuthClaim | PubClaim | DelClaim
  type DirOutcome = DirUnavailable | DirRejected | DirResolved(str)
  type PubOutcome = PubAttempt | PubSuccess | PubFailure
  type Claim = { id: int, kind: ClaimKind, prev: Phase, expiresAt: int }
  type Retry = { attempts: int, notBefore: int }
  type InboxRecord = {
    rawBytes: int, reservedAt: int, expiresAt: int,
    archiveCommitted: bool, authority: str, authorityCurrent: bool,
    phase: Phase, authRetry: Retry, pubRetry: Retry, claim: Claim
  }
  type State = { records: str -> InboxRecord, tombstones: str -> int, nextClaimId: int, now: int }
  type Ghost = { committedKeys: Set[str], publishedCount: str -> int, deletedCommitted: Set[str], recoveredClaims: Set[ClaimKind] }

  pure val KEYS = Set("k1", "k2", "k3")
  pure val AUTHS = Set("a1", "a2")
  pure val LIFECYCLE_TICKS = 8
  pure val CLAIM_LEASE = 2
  pure val AUTH_MAX = 2
  pure val PUB_MAX = 2
  pure val BASE_DELAY = 1
  pure val MAX_DELAY = 2
  pure val BYTE_CAP = 4
  pure val OBJ_CAP = 3
  pure val ID_CAP = 2
  pure val TOMBSTONE_TTL = 250
  pure val NO_CLAIM: Claim = { id: 0, kind: NoClaim, prev: Reserved, expiresAt: 0 }

  var s: State
  var g: Ghost

  pure def retryDelay(attempt: int): int = if (BASE_DELAY * (if (attempt <= 1) 1 else 2) < MAX_DELAY) BASE_DELAY * (if (attempt <= 1) 1 else 2) else MAX_DELAY
  pure def mapRemove(m: str -> a, k: str): str -> a = m.keys().exclude(Set(k)).mapBy(x => m.get(x))
  pure def liveTombstones(ts: str -> int, t: int): str -> int = ts.keys().filter(k => ts.get(k) > t).mapBy(k => ts.get(k))
  pure def totalBytes(recs: str -> InboxRecord): int = recs.keys().fold(0, (acc, k) => acc + recs.get(k).rawBytes)
  pure def activeIds(recs: str -> InboxRecord): Set[str] = recs.keys().filter(k => recs.get(k).authority != "").map(k => recs.get(k).authority)
  pure def clearTo(r: InboxRecord, p: Phase): InboxRecord = { ...r, phase: p, authority: "", authorityCurrent: false, claim: NO_CLAIM }
  pure def isExpiredClaim(r: InboxRecord, t: int): bool = r.claim.kind != NoClaim and r.claim.expiresAt <= t

  action init = all {
    s' = { records: Map(), tombstones: Map(), nextClaimId: 1, now: 0 },
    g' = { committedKeys: Set(), publishedCount: KEYS.mapBy(_ => 0), deletedCommitted: Set(), recoveredClaims: Set() },
  }

  action reserve(k: str, bytes: int): bool = {
    val ts = liveTombstones(s.tombstones, s.now)
    all {
      not(k.in(s.records.keys())), not(k.in(ts.keys())),
      totalBytes(s.records) + bytes <= BYTE_CAP, s.records.keys().size() + 1 <= OBJ_CAP,
      s' = { ...s, tombstones: ts, records: s.records.put(k, {
        rawBytes: bytes, reservedAt: s.now, expiresAt: s.now + LIFECYCLE_TICKS,
        archiveCommitted: false, authority: "", authorityCurrent: false, phase: Reserved,
        authRetry: { attempts: 0, notBefore: s.now }, pubRetry: { attempts: 0, notBefore: s.now }, claim: NO_CLAIM
      }) },
      g' = g,
    }
  }

  action commitArchive(k: str): bool = all {
    k.in(s.records.keys()),
    val r = s.records.get(k)
    all {
      r.phase != DeletionClaimed, not(r.archiveCommitted), s.now < r.expiresAt,
      s' = { ...s, records: s.records.set(k, { ...r, archiveCommitted: true, phase: AwaitingAuthority }) },
      g' = { ...g, committedKeys: g.committedKeys.union(Set(k)) },
    }
  }
  action cancelReservation(k: str): bool = all {
    k.in(s.records.keys()),
    val r = s.records.get(k)
    all { r.phase == Reserved, not(r.archiveCommitted), s' = { ...s, records: mapRemove(s.records, k) }, g' = g }
  }
  action beginAuthorityClaim(k: str): bool = all {
    k.in(s.records.keys()),
    val r = s.records.get(k)
    val c: Claim = { id: s.nextClaimId, kind: AuthClaim, prev: r.phase, expiresAt: s.now + CLAIM_LEASE }
    all {
      r.archiveCommitted, r.authRetry.notBefore <= s.now,
      or(r.phase == AwaitingAuthority, and(r.phase == Ready, not(r.authorityCurrent))),
      s' = { ...s, nextClaimId: s.nextClaimId + 1, records: s.records.set(k, { ...r, phase: AuthorityClaiming, authorityCurrent: false, claim: c }) }, g' = g,
    }
  }
  action applyDirectoryResult(k: str, outcome: DirOutcome): bool = all {
    k.in(s.records.keys()),
    val r = s.records.get(k)
    val ids = activeIds(s.records)
    val upd = match outcome {
      | DirUnavailable => {
          val na = r.authRetry.attempts + 1
          if (na >= AUTH_MAX) { ...clearTo(r, Abandoned), authRetry: { ...r.authRetry, attempts: na } }
          else { ...r, phase: r.claim.prev, claim: NO_CLAIM, authRetry: { attempts: na, notBefore: s.now + retryDelay(na) } }
        }
      | DirRejected => clearTo(r, AuthorityRejected)
      | DirResolved(auth) => {
          val exceedsId = and(r.claim.prev == AwaitingAuthority, not(auth.in(ids)) and ids.size() + 1 > ID_CAP)
          if (or(and(r.claim.prev == Ready, r.authority != auth), exceedsId)) clearTo(r, AuthorityRejected)
          else { ...r, phase: Ready, authority: auth, authorityCurrent: r.claim.prev == Ready, claim: NO_CLAIM, authRetry: { attempts: 0, notBefore: s.now } }
        }
    }
    all { r.phase == AuthorityClaiming, r.claim.kind == AuthClaim, s' = { ...s, records: s.records.set(k, upd) }, g' = g }
  }
  action claimPublication(k: str): bool = all {
    k.in(s.records.keys()),
    val r = s.records.get(k)
    val c: Claim = { id: s.nextClaimId, kind: PubClaim, prev: Ready, expiresAt: s.now + CLAIM_LEASE }
    all {
      r.phase == Ready, r.archiveCommitted, r.authority != "", r.authorityCurrent,
      r.authRetry.notBefore <= s.now, r.pubRetry.notBefore <= s.now,
      s' = { ...s, nextClaimId: s.nextClaimId + 1, records: s.records.set(k, { ...r, phase: PublicationClaimed, claim: c, pubRetry: { ...r.pubRetry, attempts: r.pubRetry.attempts + 1 } }) }, g' = g,
    }
  }
  action finishPublication(k: str, outcome: PubOutcome): bool = all {
    k.in(s.records.keys()),
    val r = s.records.get(k)
    all {
      or(r.phase == PublicationClaimed, r.phase == PublicationAttempted),
      match outcome {
        | PubAttempt => all { r.phase == PublicationClaimed, s' = { ...s, records: s.records.set(k, { ...r, phase: PublicationAttempted }) }, g' = g }
        | PubSuccess => all {
            s' = { ...s, records: mapRemove(s.records, k), tombstones: liveTombstones(s.tombstones, s.now).put(k, s.now + TOMBSTONE_TTL) },
            g' = { ...g, publishedCount: g.publishedCount.set(k, g.publishedCount.get(k) + 1) },
          }
        | PubFailure => {
            val upd = if (r.pubRetry.attempts >= PUB_MAX) clearTo(r, Abandoned)
              else { ...r, phase: Ready, authorityCurrent: false, claim: NO_CLAIM, pubRetry: { ...r.pubRetry, notBefore: s.now + retryDelay(r.pubRetry.attempts) } }
            all { s' = { ...s, records: s.records.set(k, upd) }, g' = g }
          }
      },
    }
  }
  action claimExpiredDeletion(k: str): bool = all {
    k.in(s.records.keys()),
    val r = s.records.get(k)
    val prev = if (r.phase == Reserved) Reserved else Abandoned
    val c: Claim = { id: s.nextClaimId, kind: DelClaim, prev: prev, expiresAt: s.now + CLAIM_LEASE }
    all {
      r.expiresAt <= s.now, r.phase.in(Set(Reserved, AuthorityRejected, Abandoned)),
      s' = { ...s, nextClaimId: s.nextClaimId + 1, records: s.records.set(k, { ...r, phase: DeletionClaimed, claim: c }) }, g' = g,
    }
  }
  action finalizeDeletion(k: str): bool = all {
    k.in(s.records.keys()),
    val r = s.records.get(k)
    all {
      r.phase == DeletionClaimed, r.claim.kind == DelClaim,
      s' = { ...s, records: mapRemove(s.records, k), tombstones: liveTombstones(s.tombstones, s.now).put(k, s.now + TOMBSTONE_TTL) },
      g' = if (r.archiveCommitted) { ...g, deletedCommitted: g.deletedCommitted.union(Set(k)) } else g,
    }
  }

  pure def recoverRecord(r: InboxRecord, t: int): InboxRecord =
    if (r.claim.kind == NoClaim or r.claim.expiresAt > t) r
    else if (r.claim.kind == AuthClaim)
      val na = r.authRetry.attempts + 1
      if (na >= AUTH_MAX) { ...clearTo(r, Abandoned), authRetry: { ...r.authRetry, attempts: na } }
      else { ...r, phase: r.claim.prev, authorityCurrent: false, claim: NO_CLAIM, authRetry: { attempts: na, notBefore: t + retryDelay(na) } }
    else if (r.claim.kind == PubClaim)
      if (r.pubRetry.attempts >= PUB_MAX) clearTo(r, Abandoned)
      else { ...r, phase: Ready, authorityCurrent: false, claim: NO_CLAIM, pubRetry: { ...r.pubRetry, notBefore: t + retryDelay(r.pubRetry.attempts) } }
    else { ...r, phase: r.claim.prev, claim: NO_CLAIM }

  action recover: bool = {
    val expKinds = s.records.keys().filter(k => isExpiredClaim(s.records.get(k), s.now)).map(k => s.records.get(k).claim.kind)
    all {
      expKinds.size() > 0 or s.tombstones.keys().exists(k => s.tombstones.get(k) <= s.now),
      s' = { ...s, records: s.records.keys().mapBy(k => recoverRecord(s.records.get(k), s.now)), tombstones: liveTombstones(s.tombstones, s.now) },
      g' = { ...g, recoveredClaims: g.recoveredClaims.union(expKinds) },
    }
  }

  action advanceTime(dt: int): bool = all { s' = { ...s, now: s.now + dt }, g' = g }

  action step = {
    nondet k = KEYS.oneOf()
    any {
      { nondet bytes = Set(1, 2).oneOf(); reserve(k, bytes) },
      commitArchive(k), cancelReservation(k), beginAuthorityClaim(k),
      applyDirectoryResult(k, DirUnavailable), applyDirectoryResult(k, DirRejected),
      { nondet auth = AUTHS.oneOf(); applyDirectoryResult(k, DirResolved(auth)) },
      claimPublication(k), finishPublication(k, PubAttempt),
      finishPublication(k, PubSuccess), finishPublication(k, PubFailure),
      claimExpiredDeletion(k), finalizeDeletion(k), recover,
      { nondet dt = Set(1, 2, 5).oneOf(); advanceTime(dt) },
    }
  }

  // Invariant 1: Every committed archive is active, published, or legally expired-deleted.
  val no_lost_message: bool = g.committedKeys.forall(k =>
    (k.in(s.records.keys()) and s.records.get(k).archiveCommitted)
      or g.publishedCount.get(k) >= 1 or k.in(g.deletedCommitted))

  // Invariant 2: At most one publication per key (within tombstone TTL), disjoint tombstones, unique claims.
  val no_duplicate_commit: bool = all {
    KEYS.forall(k => g.publishedCount.get(k) <= 1),
    s.records.keys().intersect(s.tombstones.keys()) == Set(),
    s.records.keys().forall(k1 => s.records.keys().forall(k2 =>
      (k1 != k2 and s.records.get(k1).claim.kind != NoClaim and s.records.get(k2).claim.kind != NoClaim)
        implies s.records.get(k1).claim.id != s.records.get(k2).claim.id)),
    s.records.keys().forall(k => s.records.get(k).claim.id < s.nextClaimId),
  }

  // Invariant 3: Exact 9-phase shape, bounded crash-recovery leases, and finite progress deadlines.
  pure def wellFormedRecord(r: InboxRecord): bool = all {
    r.expiresAt == r.reservedAt + LIFECYCLE_TICKS,
    r.authorityCurrent implies r.authRetry.attempts == 0,
    match r.phase {
      | Reserved => not(r.archiveCommitted) and r.authority == "" and not(r.authorityCurrent) and r.claim.kind == NoClaim
      | AwaitingAuthority => r.archiveCommitted and r.authority == "" and not(r.authorityCurrent) and r.claim.kind == NoClaim and r.authRetry.attempts < AUTH_MAX
      | AuthorityClaiming => r.archiveCommitted and not(r.authorityCurrent) and r.claim.kind == AuthClaim and r.claim.expiresAt >= r.reservedAt and r.authRetry.attempts < AUTH_MAX and ((r.claim.prev == AwaitingAuthority and r.authority == "") or (r.claim.prev == Ready and r.authority != ""))
      | Ready => r.archiveCommitted and r.authority != "" and r.claim.kind == NoClaim and r.authRetry.attempts < AUTH_MAX and r.pubRetry.attempts < PUB_MAX
      | PublicationClaimed => r.archiveCommitted and r.authority != "" and r.authorityCurrent and r.claim.kind == PubClaim and r.claim.prev == Ready and r.claim.expiresAt >= r.reservedAt and r.pubRetry.attempts >= 1 and r.pubRetry.attempts <= PUB_MAX
      | PublicationAttempted => r.archiveCommitted and r.authority != "" and r.authorityCurrent and r.claim.kind == PubClaim and r.claim.prev == Ready and r.claim.expiresAt >= r.reservedAt and r.pubRetry.attempts >= 1 and r.pubRetry.attempts <= PUB_MAX
      | AuthorityRejected => r.archiveCommitted and r.authority == "" and not(r.authorityCurrent) and r.claim.kind == NoClaim
      | Abandoned => r.archiveCommitted and r.authority == "" and not(r.authorityCurrent) and r.claim.kind == NoClaim and r.authRetry.attempts <= AUTH_MAX and r.pubRetry.attempts <= PUB_MAX
      | DeletionClaimed => r.claim.kind == DelClaim and r.claim.expiresAt >= r.reservedAt and r.authority == "" and not(r.authorityCurrent) and ((r.claim.prev == Reserved and not(r.archiveCommitted)) or (r.claim.prev == Abandoned and r.archiveCommitted))
    }
  }
  val no_stuck_phase: bool = s.records.keys().forall(k => {
    val r = s.records.get(k)
    val rec = recoverRecord(r, s.now)
    wellFormedRecord(r) and (isExpiredClaim(r, s.now) implies (rec.claim.kind == NoClaim and wellFormedRecord(rec)))
  })
  val safety_invariants: bool = all { no_lost_message, no_duplicate_commit, no_stuck_phase }
  val all_claims_recovered: bool = Set(AuthClaim, PubClaim, DelClaim).subseteq(g.recoveredClaims)

  run crashRecoveryProgressTest = init
    .then(reserve("k1", 1)).then(commitArchive("k1")).then(beginAuthorityClaim("k1"))
    .then(advanceTime(CLAIM_LEASE)).then(recover).expect(s.records.get("k1").phase == AwaitingAuthority and AuthClaim.in(g.recoveredClaims))
    .then(advanceTime(MAX_DELAY)).then(beginAuthorityClaim("k1")).then(applyDirectoryResult("k1", DirResolved("a1")))
    .then(beginAuthorityClaim("k1")).then(applyDirectoryResult("k1", DirResolved("a1")))
    .then(claimPublication("k1")).then(finishPublication("k1", PubAttempt)).then(advanceTime(CLAIM_LEASE)).then(recover)
    .expect(s.records.get("k1").phase == Ready and not(s.records.get("k1").authorityCurrent) and s.records.get("k1").claim.kind == NoClaim and PubClaim.in(g.recoveredClaims))
    .then(advanceTime(MAX_DELAY)).then(beginAuthorityClaim("k1")).then(applyDirectoryResult("k1", DirResolved("a1")))
    .then(claimPublication("k1")).then(finishPublication("k1", PubSuccess)).expect(g.publishedCount.get("k1") == 1)
    .then(reserve("k2", 1)).then(advanceTime(LIFECYCLE_TICKS)).then(claimExpiredDeletion("k2"))
    .then(advanceTime(CLAIM_LEASE)).then(recover).expect(s.records.get("k2").phase == Reserved and all_claims_recovered)
    .then(claimExpiredDeletion("k2")).then(finalizeDeletion("k2")).expect(not("k2".in(s.records.keys())) and safety_invariants)
}

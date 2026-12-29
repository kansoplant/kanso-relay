# Local Node Daemon fault matrix addendum — I-01/I-02/I-03 (+R1)

Scope: narrow L3 integration rehearsal only. No merge, deploy,
active route or native qualification.

| ID | Scenario | Expected |
| --- | --- | --- |
| I-01a | Revoke during loadedThreads/readThread/verifyProcess/rolloutState | Final gate sees denial; 0 sends, 0 ACK, refused_before_accept |
| I-01b | Revoke during delayed wrapper lane wait | Second command refused at final gate; only first send exists |
| I-01c | Permission deadline equals final-gate time | Expired (`now >= deadline`); 0 sends, 0 ACK |
| I-02a | Real S1 ciphertext digest vs plaintext digest | Distinct named digests linked by AttemptDigestBinding v1; wrapper receives plaintext digest, evidence carries server digest |
| I-02b | Node substitutes plaintext digest as server digest | Grant binding mismatch/hold; FakeS1 does not echo it; 0 sends |
| I-03a | Canonical response lost, clock advances, resume | Identical retained evidence incl. observedAt/hash; settles, one send |
| I-03b | Restart with durable retained payload, clock advances | Identical replay; settles without remint |
| I-03c | Same evidence ID, changed payload | Evidence conflict/hold; original retained, no overwrite |
| I-01-R1 | Final (second) recheck malformed/contradictory only: truthy-string allowed, allowed+denialCode, NaN checkedAtMs, allowed without deadline, denied without code, empty/null | Strict shared validation => inject_permission_unknown; 0 sends, 0 ACK |
| I-03-R1 | Retain persistence fails (missing store dir), storage recovers, server accepts + response lost, clock advances, client restart with server evidence preserved | No cache entry before durable write; retry persists before confirm; byte-identical replay incl. observedAt/hash; settles, one send |

Rulings 1–6 are recorded in ADR-0039 amendment. Remaining gaps:
canonical disposition contract, historical lookup + server continuity
O1, provider/thread provenance, successor reconcile_append approval,
real S1/PostgreSQL composition beyond contract functions, and
Windows/native qualification.

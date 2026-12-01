# ADR-0002: Application shape, data access and jobs

Status: accepted for M1, 2026-11-30

## Decision

- One Next.js (App Router) TypeScript app. Server-only data access.
- Supabase Postgres + Auth + private Storage. Users reach the database as the `authenticated` role with their own session, so Row Level Security applies to every query. Default deny on every table.
- Tenant and role are derived from the signed-in user's membership, never from request bodies.
- Background work uses a Postgres job table (idempotency key, lease with fencing token, atomic budget reservation) rather than pgmq, which is labeled public alpha and lacks retry limits and atomic budget reservation. Worker host decided at M4.
- Knowledge retrieval: Postgres full-text search first (M2).

## Alternatives considered

Supabase Queues (pgmq), Railway worker in M1, a multi-package monorepo. All deferred as unnecessary for M1.

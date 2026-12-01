# ADR-0001: Isolation from TampaWebsiteServices.com and hosting

Status: accepted by owner, 2026-11-30

## Decision

- New private repo `tws-intelligence-command-center`, no shared code with `tampa-website-services`.
- Hosting: a separate Vercel project in team TPG. The M0 review recommended a new team; the owner approved a project-level exception. Mitigations: a project-scoped spend budget that pauses only this project, Vercel Authentication on all deployments, no custom domain, no shared environment variables.
- Database/auth/storage: a separate Supabase project (`qsrhjmutyhxjhejvcgqj`) in the owner's existing Pro org. Exception approved by owner. The org spend cap and billing are shared with the website and three other projects.
- Runtime never holds the Supabase service_role key. `src/lib/env.ts` blocks website resource IDs and website secret names.

## Consequences

The website and this app can still affect each other through the shared Vercel team bill and the shared Supabase org spend cap. Revisit before M5 (production) whether to move to a dedicated team and org.

import { defineConfig } from 'astro/config'
import starlight from '@astrojs/starlight'
import skills from 'astro-skills'
import starlightLinksValidator from 'starlight-links-validator'
import starlightLlmsTxt from 'starlight-llms-txt'
import starlightImageZoom from 'starlight-image-zoom'
import starlightScrollToTop from 'starlight-scroll-to-top'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
    listDocsPages,
    llmsDescription,
    llmsDetails,
} from './src/agent-docs/llms-entry.ts'
import { CURRENT_VERSION } from './src/content/indicators.ts'
import { readableTablesIntegration } from './src/readable-tables.mjs'
import { diagramsIntegration } from './src/components/diagrams/index.ts'

// llms.txt is the agent entry point: description, agent guidance and a page
// index of markdown twins (src/agent-docs/llms-entry.ts). Counts come from
// metrics.json, never typed by hand.
const docsMetrics = JSON.parse(
    readFileSync(new URL('./src/data/metrics.json', import.meta.url), 'utf8'),
)
const docsPages = listDocsPages(
    fileURLToPath(new URL('./src/content/docs', import.meta.url)),
)

export default defineConfig({
    // Docs now deploy to a custom domain at the root path.
    site: 'https://docs.reactiveagents.dev',
    base: '/',
    // Cortex owns :4321 (its API port, wired into .withCortex()) and :5173 (Vite UI);
    // docs dev and preview use :4300 so both run side by side.
    server: { port: 4300 },
    // Starlight 0.43 no longer sets :where() scoping for us, so Astro's default
    // (data-attribute, +1 specificity) would apply. Keep the pre-0.43 :where()
    // behavior so our component-scoped overrides (Header, PageSidebar,
    // EmailSubscribe, HeroStarBadge, Feedback*) keep their existing cascade
    // against Starlight's layered CSS. Astro-level option, not a starlight() one.
    scopedStyleStrategy: 'where',
    integrations: [
        skills(),
        // Build-time classes for tables (scroll wrapper, stacked rows on
        // phones, sticky header on long tables) and for entry lists; the CSS
        // is in src/styles/custom.css. Adds a HAST plugin to the Markdown
        // processor (Sätteri), so it applies to .md and .mdx pages. Listed
        // before starlight() so it runs before Starlight's heading links.
        readableTablesIntegration(),
        // Draws the docs diagrams (src/components/diagrams/) where a `.md`
        // page writes `<div data-ra-diagram="name"></div>`; `.mdx` pages use
        // the <Diagram /> component. Same HAST-plugin wiring as above.
        diagramsIntegration(),
        starlight({
            title: 'Reactive Agents',
            description:
                'Build on a transparent harness that you can control and adapts to your use-case. An open-source TypeScript framework for building agents, powered by the Catalyst Harness, for local models and frontier APIs. Every run gets an evidence receipt and a trace you can diagnose. Built on Effect-TS.',
            social: [
                {
                    icon: 'github',
                    label: 'GitHub',
                    href: 'https://github.com/tylerjrbuell/reactive-agents-ts',
                },
                {
                    icon: 'comment',
                    label: 'GitHub Discussions',
                    href: 'https://github.com/tylerjrbuell/reactive-agents-ts/discussions',
                },
                {
                    icon: 'discord',
                    label: 'Discord',
                    href: 'https://discord.gg/Mp99vQam3Q',
                },
                {
                    icon: 'npm',
                    label: 'npm',
                    href: 'https://www.npmjs.com/package/reactive-agents',
                },
            ],
            favicon: '/favicon.svg',
            logo: {
                light: './src/assets/logo-light.svg',
                dark: './src/assets/logo-dark.svg',
                replacesTitle: false,
            },
            lastUpdated: true,
            // "Edit this page on GitHub" link — community PR funnel
            editLink: {
                baseUrl:
                    'https://github.com/tylerjrbuell/reactive-agents-ts/edit/main/apps/docs/',
            },
            // Pagination is on by default in Starlight; explicit for clarity
            pagination: true,
            // Plugins — each chosen for engagement, integrity, or LLM-friendliness
            plugins: [
                // Build-time check for broken internal links. Fails the build if any
                // doc references a path that no longer exists. Free retention safety net.
                starlightLinksValidator({
                    errorOnRelativeLinks: false, // Starlight uses many relative paths; only block hard breaks
                    errorOnInvalidHashes: false, // anchors get added/renamed often; warn but don't block
                    // /playground/ is a plain Astro page (src/pages/), not a
                    // content/docs entry, so the validator can't resolve it.
                    exclude: ['/playground/'],
                }),
                // Click-to-zoom on every image. Cortex screenshots are large and
                // unreadable inline; zoom modal makes the actual UI visible.
                starlightImageZoom(),
                // Generates /llms.txt + /llms-full.txt — a flat plain-text view of
                // the entire docs site, optimized for LLM ingestion. On-brand for an
                // AI agent framework: the docs are themselves consumable by agents.
                // Per-page markdown twins (<page>.md) come from src/pages/[...slug].md.ts.
                starlightLlmsTxt({
                    projectName: 'Reactive Agents',
                    // Diagrams: drop the drawings (an SVG is noise as text);
                    // the figure's caption and "Text version" list stay.
                    customSelectors: { all: ['.ra-dg-art'] },
                    description: llmsDescription(docsMetrics.providers),
                    details: llmsDetails({
                        pages: docsPages,
                        version: CURRENT_VERSION,
                    }),
                    optionalLinks: [
                        {
                            label: 'GitHub repo',
                            url: 'https://github.com/tylerjrbuell/reactive-agents-ts',
                            description: 'Source code, issues, releases',
                        },
                        {
                            label: 'GitHub Discussions',
                            url: 'https://github.com/tylerjrbuell/reactive-agents-ts/discussions',
                            description: 'Questions, ideas and show-and-tell',
                        },
                        {
                            label: 'Discord',
                            url: 'https://discord.gg/Mp99vQam3Q',
                            description: 'Community chat',
                        },
                    ],
                }),
                // Scroll-to-top button, centered at the bottom so it never sits
                // under the floating feedback/chat button in the corner.
                starlightScrollToTop({ position: 'center' }),
            ],
            expressiveCode: {
                themes: ['github-dark', 'github-light'],
                defaultProps: {
                    // bash/sh/shell blocks get the terminal frame by default
                    overridesByLang: {
                        bash: { frame: 'terminal' },
                        sh: { frame: 'terminal' },
                        shell: { frame: 'terminal' },
                    },
                },
            },
            customCss: ['./src/styles/custom.css', './src/styles/diagrams.css'],
            // Sidebar badges (stability, New/Updated) come from page frontmatter.
            routeMiddleware: './src/route-middleware.ts',
            head: [
                // "Highlight what's new" preference, applied before first paint so
                // hidden markers never flash. Key/attribute mirror
                // src/scripts/whats-new-toggle.ts (a test pins them together).
                {
                    tag: 'script',
                    content:
                        "try{if(localStorage.getItem('ra-whats-new')==='off')document.documentElement.setAttribute('data-ra-whats-new','off')}catch(e){}",
                },
                // The COI service worker (public/coi-serviceworker.js) injects
                // COOP/COEP client-side so StackBlitz WebContainers can boot. It
                // wraps every fetch of the pages that register it, so it is
                // registered ONLY by the playground pages (src/pages/playground.astro
                // and guides/playground.mdx), never site-wide. This one-time
                // cleanup unregisters a copy registered by an earlier site-wide
                // build (a stale worker also hijacks other apps on the same
                // localhost origin). Playground pages are skipped.
                {
                    tag: 'script',
                    content:
                        "try{if(!/^\\/(guides\\/)?playground\\/?$/.test(location.pathname)&&navigator.serviceWorker)navigator.serviceWorker.getRegistrations().then(function(rs){rs.forEach(function(r){var w=r.active||r.waiting||r.installing;if(w&&/coi-serviceworker\\.js$/.test(w.scriptURL))r.unregister()})}).catch(function(){})}catch(e){}",
                },
                {
                    tag: 'script',
                    attrs: {
                        defer: true,
                        src: 'https://analytics.reactiveagents.dev/script.js',
                        'data-website-id':
                            '4d58acb5-d15f-428c-8e0d-9f992fc5ba91',
                        'data-domains': 'docs.reactiveagents.dev',
                    },
                },
                // Deep tracking — custom events for code copies, outbound clicks,
                // CTAs, tab switches, search queries, scroll depth, and the
                // "Was this helpful?" feedback widget. See public/umami-deep.js.
                {
                    tag: 'script',
                    attrs: {
                        defer: true,
                        src: '/umami-deep.js',
                    },
                },
                {
                    tag: 'script',
                    attrs: {
                        defer: true,
                        src: 'https://context7.com/widget.js',
                        'data-library': '/tylerjrbuell/reactive-agents-ts',
                        'data-color': '#7c3aed',
                        'data-position': 'bottom-right',
                        'data-placeholder': 'Ask about Reactive Agents...',
                    },
                },
            ],
            components: {
                // Adds per-page og:image/twitter:image + Schema.org JSON-LD on top of
                // Starlight's default head (SEO rich snippets + AEO answer-engine grounding).
                Head: './src/components/Head.astro',
                // Adds a "Playground" button to the header's right-hand group,
                // linking straight to the full-page StackBlitz editor.
                Header: './src/components/Header.astro',
                // Custom splash hero on the home page: a "code → proof" visual
                // (builder snippet resolving into a real verdict) with the brand
                // glyph kept as a small accent. Falls back to Starlight's default
                // Hero on any other splash page.
                Hero: './src/components/Hero.astro',
                PageTitle: './src/components/PageTitle.astro',
                Footer: './src/components/Footer.astro',
                // Append the release-subscribe form under the right-hand TOC on every page.
                PageSidebar: './src/components/PageSidebar.astro',
            },
            // Curated, progressive information architecture. The onboarding path
            // ("Get Started") is ordered, not alphabetical, so a new reader is never
            // dropped into a flat A–Z dump. After it come the capability domains a
            // reader scans for (Build, Frontend & UI, Reasoning & Harness, Observe &
            // Verify, Cortex Studio, Safety & Control, Connect & Extend, Ship to
            // Production), then
            // concepts, recipes, help, and Reference last. Every page has exactly
            // one entry; the domain groups start collapsed so the whole map fits
            // on one screen (Starlight expands the group holding the current page).
            // Badges are never written here: stability and New/Updated come from
            // page frontmatter via route-middleware.ts.
            //
            // Structure rules (Diátaxis inside the domain groups), enforced by
            // tests/docs-structure.test.ts from src/content/docs-structure.ts:
            // groups nest at most 2 deep (3 under Cortex Studio); a group has 2
            // to 9 direct items; every top-level group opens on an "Overview"
            // link ("Introduction" in Get Started); the links of a group run
            // tutorial, how-to, explanation by each page's `type` frontmatter
            // (the direct links of Get Started are exempt: they follow the
            // order a newcomer needs);
            // reference pages are listed only under Reference; every page has
            // exactly one entry.
            sidebar: [
                {
                    label: 'Get Started',
                    items: [
                        // Reading order for a newcomer, not kind order: the
                        // install how-to comes before the two tutorials that
                        // need it (KIND_ORDER_EXEMPT_GROUPS in
                        // src/content/docs-structure.ts). The Compare
                        // sub-group keeps kind order.
                        { label: 'Introduction', link: 'guides/introduction/' },
                        { label: 'Installation', link: 'guides/installation/' },
                        { label: 'Quickstart', link: 'guides/quickstart/' },
                        {
                            label: 'Your First Agent',
                            link: 'guides/your-first-agent/',
                        },
                        {
                            label: 'Scaffold a Project',
                            link: 'features/create-reactive-agent/',
                        },
                        {
                            label: 'Choosing a Stack',
                            link: 'guides/choosing-a-stack/',
                        },
                        {
                            label: 'Build AI Agents in TypeScript',
                            link: 'guides/build-ai-agents-typescript/',
                        },
                        {
                            label: 'Compare',
                            collapsed: true,
                            items: [
                                {
                                    label: 'Migrating from LangChain',
                                    link: 'guides/migrating-from-langchain/',
                                },
                                { label: 'Benchmarks', link: 'features/benchmarks/' },
                                {
                                    label: 'vs. LangGraph',
                                    link: 'guides/reactive-agents-vs-langgraph/',
                                },
                                {
                                    label: 'vs. Mastra',
                                    link: 'guides/reactive-agents-vs-mastra/',
                                },
                                {
                                    label: 'vs. Vercel AI SDK',
                                    link: 'guides/reactive-agents-vs-vercel-ai-sdk/',
                                },
                                {
                                    label: 'vs. Agent SDKs (OpenAI/Claude)',
                                    link: 'guides/reactive-agents-vs-agent-sdks/',
                                },
                            ],
                        },
                    ],
                },
                {
                    // The building blocks every agent is made of.
                    label: 'Build',
                    collapsed: true,
                    items: [
                        { label: 'Overview', link: 'guides/build/' },
                        {
                            label: 'Models',
                            collapsed: true,
                            items: [
                                {
                                    label: 'LLM Providers',
                                    link: 'features/llm-providers/',
                                },
                                { label: 'Vercel AI SDK Bridge', link: 'features/ai-sdk-bridge/' },
                                {
                                    label: 'Amazon Bedrock',
                                    link: 'features/amazon-bedrock/',
                                },
                                { label: 'Local Models', link: 'guides/local-models/' },
                                {
                                    label: 'Ollama Tool Calling Fixes',
                                    link: 'guides/ollama-tool-calling-not-working/',
                                },
                                {
                                    label: 'Local Model Performance',
                                    link: 'features/local-model-performance/',
                                },
                                { label: 'Model Reliability Matrix', link: 'guides/model-reliability-matrix/' },
                                { label: 'Third-Party Benchmarks (BFCL v4)', link: 'guides/third-party-benchmarks/' },
                            ],
                        },
                        { label: 'Prompts', link: 'features/prompts/' },
                        {
                            label: 'Tools',
                            collapsed: true,
                            items: [
                                { label: 'Overview', link: 'guides/tools/' },
                                { label: 'Built-in Tools', link: 'guides/tools/built-in-tools/' },
                                { label: 'Custom Tools', link: 'guides/tools/custom-tools/' },
                                { label: 'MCP Tools', link: 'guides/tools/mcp-tools/' },
                                { label: 'MCP OAuth', link: 'guides/tools/mcp-oauth/' },
                                { label: 'Scoping and Policy', link: 'guides/tools/scoping-and-policy/' },
                                { label: 'Execution and Results', link: 'guides/tools/execution-and-results/' },
                            ],
                        },
                        {
                            label: 'Typed Structured Output',
                            link: 'guides/structured-output/',
                        },
                        {
                            label: 'Multimodal Input',
                            link: 'guides/multimodal/',
                        },
                        {
                            label: 'Streaming Responses',
                            link: 'features/streaming/',
                        },
                        // The recipe's one sidebar entry: it is the page for agent.chat().
                        {
                            label: 'Chat & Sessions',
                            link: 'cookbook/chat-and-sessions/',
                        },
                        { label: 'Memory', link: 'guides/memory/' },
                    ],
                },
                {
                    // Everything for building a frontend on an agent. Placed right after Build so
                    // a developer who just built an agent finds the UI path next. Cortex Studio
                    // (the reference app) has its own group after Observe & Verify; the landing page links it.
                    label: 'Frontend & UI',
                    collapsed: true,
                    items: [
                        { label: 'Overview', link: 'features/frontend-and-ui/' },
                        // The tutorial comes first. It is this recipe's one
                        // sidebar entry (the Cookbook overview links it).
                        {
                            label: 'Tutorial: Next.js Agent',
                            link: 'cookbook/nextjs-ai-agent/',
                        },
                        // Single pages sit at the top level of the group: a
                        // sub-group holding one page only adds a click.
                        {
                            label: 'Web Integration (React, Vue, Svelte)',
                            link: 'guides/web-integration/',
                        },
                        {
                            label: 'Agentic UI Core',
                            link: 'features/agentic-ui-core/',
                        },
                        {
                            label: 'Drop-in UI Blocks',
                            collapsed: true,
                            items: [
                                {
                                    label: 'Overview',
                                    link: 'features/agentic-ui-blocks/',
                                },
                                {
                                    label: 'Composer and Slash Menu',
                                    link: 'features/agentic-ui-composer/',
                                },
                                {
                                    label: 'Cards and Config Shell',
                                    link: 'features/agentic-ui-cards-config/',
                                },
                                {
                                    label: 'Lists, Tooltips and Toasts',
                                    link: 'features/agentic-ui-lists-toasts/',
                                },
                                {
                                    label: 'Context Window Views and Markdown',
                                    link: 'features/agentic-ui-context-and-markdown/',
                                },
                                {
                                    label: 'React Drop-in Blocks',
                                    link: 'features/agentic-ui-react-blocks/',
                                },
                                {
                                    label: 'Vue Drop-in Blocks',
                                    link: 'features/agentic-ui-vue-blocks/',
                                },
                            ],
                        },
                    ],
                },
                {
                    // How the agent thinks, and the typed knobs on the harness around it.
                    label: 'Reasoning & Harness',
                    collapsed: true,
                    items: [
                        { label: 'Overview', link: 'guides/reasoning-and-harness/' },
                        {
                            label: 'Strategies',
                            collapsed: true,
                            items: [
                                {
                                    label: 'Reasoning Strategies',
                                    link: 'guides/reasoning/',
                                },
                                {
                                    label: 'Choosing a Strategy',
                                    link: 'guides/choosing-strategies/',
                                },
                            ],
                        },
                        {
                            label: 'Plan Review (agent.plan)',
                            link: 'guides/plan-then-execute/',
                        },
                        { label: 'Code Action', link: 'features/code-action/' },
                        {
                            label: 'Judgment Layer',
                            link: 'features/judgment-layer/',
                        },
                        {
                            label: 'Context',
                            collapsed: true,
                            items: [
                                {
                                    label: 'Context Engineering',
                                    link: 'guides/context-engineering/',
                                },
                                {
                                    label: 'Context Synthesis',
                                    link: 'features/intelligent-context-synthesis/',
                                },
                            ],
                        },
                        {
                            label: 'Harness',
                            collapsed: true,
                            items: [
                                {
                                    label: 'Harness Controls (config)',
                                    link: 'features/harness-control/',
                                },
                                {
                                    label: 'Harness Control Flow (internals)',
                                    link: 'features/harness-control-flow/',
                                },
                                {
                                    label: 'Reactive Intelligence',
                                    link: 'features/reactive-intelligence/',
                                },
                            ],
                        },
                    ],
                },
                {
                    // See what a run did and why, check the answer, replay and diagnose it.
                    label: 'Observe & Verify',
                    collapsed: true,
                    items: [
                        // The overview links rax diagnose, a reference page
                        // listed under Reference > Rax CLI.
                        { label: 'Overview', link: 'guides/observe-and-verify/' },
                        {
                            label: 'Observability',
                            link: 'features/observability/',
                        },
                        {
                            label: 'OpenTelemetry Tracing',
                            link: 'features/observe/',
                        },
                        {
                            label: 'Snapshot & Replay',
                            link: 'features/snapshot-replay/',
                        },
                        {
                            label: 'Debrief & Chat',
                            link: 'features/debrief-chat/',
                        },
                        { label: 'Evaluation', link: 'features/eval/' },
                        {
                            label: 'Decision Tracing',
                            link: 'concepts/decision-tracing/',
                        },
                        {
                            label: 'Process Model (inspect, pause, fork)',
                            link: 'features/process-model/',
                        },
                        {
                            label: 'Verification',
                            link: 'features/verification/',
                        },
                    ],
                },
                {
                    // The local studio, a top-level group since 2026-12-02 (it was a
                    // sub-group of Observe & Verify with 19 direct items). Overview
                    // and Tour stay at the top; the rest sits in five sub-groups so
                    // no level lists more than seven entries. URLs are unchanged.
                    label: 'Cortex Studio',
                    collapsed: true,
                    items: [
                        { label: 'Overview', link: 'features/cortex/' },
                        { label: 'Tour', link: 'features/cortex/tour/' },
                        {
                            label: 'Chat and composer',
                            collapsed: true,
                            items: [
                                { label: 'Overview', link: 'features/cortex/chat-and-composer/' },
                                { label: 'Composer, Config and attachments', link: 'features/cortex/chat-and-composer/composer-and-config/' },
                                { label: 'Plan and Execute', link: 'features/cortex/chat-and-composer/plan-and-execute/' },
                                { label: 'Stop, compact and control', link: 'features/cortex/chat-and-composer/stop-compact-and-control/' },
                                { label: 'Sessions and turns', link: 'features/cortex/chat-and-composer/sessions-and-turns/' },
                            ],
                        },
                        {
                            label: 'Runs and control',
                            collapsed: true,
                            items: [
                                { label: 'Autonomics and Reflexes', link: 'features/cortex/autonomics-and-reflexes/' },
                                { label: 'Run view and traces', link: 'features/cortex/run-view-and-traces/' },
                                { label: 'Rerun and fork a run', link: 'features/cortex/rerun-and-fork/' },
                                { label: 'Goals, plans and loops', link: 'features/cortex/goals-plans-loops/' },
                                { label: 'Spend budgets and alerts', link: 'features/cortex/budgets/' },
                                { label: 'Approvals and questions', link: 'features/cortex/approvals-and-questions/' },
                            ],
                        },
                        {
                            label: 'Build and test',
                            collapsed: true,
                            items: [
                                { label: 'Lab builder', link: 'features/cortex/lab-builder/' },
                                { label: 'Tools, shell and workspace', link: 'features/cortex/tools-and-workspace/' },
                                { label: 'Toolsets', link: 'features/cortex/toolsets/' },
                                { label: 'Variables', link: 'features/cortex/variables/' },
                                { label: 'Memory and skills', link: 'features/cortex/memory-and-skills/' },
                                { label: 'Judgments and evals', link: 'features/cortex/judgments-and-evals/' },
                            ],
                        },
                        {
                            label: 'Connect',
                            collapsed: true,
                            items: [
                                { label: 'Gateway and channels', link: 'features/cortex/gateway-and-channels/' },
                                { label: 'Voice', link: 'features/cortex/voice/' },
                                { label: 'Connect your app', link: 'features/cortex/connect-your-app/' },
                            ],
                        },
                        {
                            label: 'Setup',
                            collapsed: true,
                            items: [
                                { label: 'Settings and keys', link: 'features/cortex/settings-and-keys/' },
                                { label: 'Local setup recipes', link: 'features/cortex/local-setup-recipes/' },
                            ],
                        },
                    ],
                },
                {
                    // Who may do what, at what cost, with a person in the loop when it matters.
                    label: 'Safety & Control',
                    collapsed: true,
                    items: [
                        { label: 'Overview', link: 'guides/safety-and-control/' },
                        { label: 'Guardrails', link: 'guides/guardrails/' },
                        {
                            label: 'Human-in-the-Loop Approval',
                            link: 'guides/durable-hitl/',
                        },
                        {
                            label: 'Interaction Modes',
                            link: 'features/interaction/',
                        },
                        {
                            label: 'Security Hardening',
                            link: 'guides/security-hardening/',
                        },
                        {
                            label: 'Cost Tracking',
                            link: 'features/cost-tracking/',
                        },
                        {
                            label: 'Cost Optimization',
                            link: 'guides/cost-optimization/',
                        },
                    ],
                },
                {
                    // Extend an agent and wire it to other agents, apps and chat platforms.
                    label: 'Connect & Extend',
                    collapsed: true,
                    items: [
                        { label: 'Overview', link: 'guides/connect-and-extend/' },
                        { label: 'Agent Skills', link: 'guides/agent-skills/' },
                        {
                            label: 'Sub-Agents',
                            collapsed: true,
                            items: [
                                { label: 'Overview', link: 'guides/sub-agents/' },
                                {
                                    label: 'Tools and Charter',
                                    link: 'guides/sub-agent-tools-and-charter/',
                                },
                                {
                                    label: 'Background and Steering',
                                    link: 'guides/sub-agent-background-and-steering/',
                                },
                            ],
                        },
                        { label: 'Lifecycle Hooks', link: 'guides/hooks/' },
                        {
                            label: 'A2A Protocol',
                            link: 'features/a2a-protocol/',
                        },
                        { label: 'Serve over MCP', link: 'guides/serve-over-mcp/' },
                        { label: 'Gateway', link: 'features/gateway/' },
                        {
                            label: 'Messaging Channels',
                            collapsed: true,
                            items: [
                                { label: 'Overview', link: 'guides/messaging-channels/' },
                                { label: 'Telegram (bot)', link: 'guides/messaging-channels/telegram/' },
                                { label: 'Signal (native)', link: 'guides/messaging-channels/signal/' },
                                { label: 'Webhook Channel', link: 'guides/messaging-channels/webhook/' },
                                { label: 'Routes', link: 'guides/messaging-channels/routes/' },
                                { label: 'Reliability and Conversations', link: 'guides/messaging-channels/reliability/' },
                                { label: 'Security and Troubleshooting', link: 'guides/messaging-channels/security-and-troubleshooting/' },
                                { label: 'Legacy MCP Setups', link: 'guides/messaging-channels/legacy-mcp-setups/' },
                            ],
                        },
                        {
                            label: 'Channel Adapters',
                            link: 'guides/channel-adapters/',
                        },
                    ],
                },
                {
                    label: 'Ship to Production',
                    collapsed: true,
                    items: [
                        { label: 'Overview', link: 'guides/ship-to-production/' },
                        {
                            label: 'Production Checklist',
                            link: 'guides/production-checklist/',
                        },
                        {
                            label: 'Deploying Agents',
                            link: 'guides/deploying-agents/',
                        },
                        {
                            label: 'Durable Execution',
                            link: 'guides/durable-execution/',
                        },
                        {
                            label: 'Resilience & Caching',
                            link: 'features/resilience/',
                        },
                    ],
                },
                {
                    label: 'How It Works',
                    collapsed: true,
                    items: [
                        // "How Reactive Agents fits together": the one picture of the group.
                        { label: 'Overview', link: 'concepts/how-it-fits/' },
                        {
                            label: 'Architecture',
                            link: 'concepts/architecture/',
                        },
                        {
                            label: 'Agent Lifecycle',
                            link: 'concepts/agent-lifecycle/',
                        },
                        {
                            label: 'Composable Kernel',
                            link: 'concepts/composable-kernel/',
                        },
                        {
                            label: 'Layer System',
                            link: 'concepts/layer-system/',
                        },
                        { label: 'Effect-TS', link: 'concepts/effect-ts/' },
                    ],
                },
                {
                    label: 'Cookbook',
                    collapsed: true,
                    // Listed by hand, not autogenerated: 17 recipes in one
                    // list broke the 9-item cap. Two recipes have their one
                    // entry elsewhere (Chat & Sessions under Build, the
                    // Next.js tutorial under Frontend & UI); the overview
                    // links both. A new recipe needs an entry here
                    // (tests/docs-structure.test.ts fails without one).
                    items: [
                        { label: 'Overview', link: 'cookbook/' },
                        { label: 'Tool Calling & MCP', link: 'cookbook/agent-tool-calling-mcp/' },
                        { label: 'Local Agents with Ollama', link: 'cookbook/local-agent-ollama/' },
                        {
                            label: 'Agents and tools',
                            collapsed: true,
                            items: [
                                { label: 'Builder Stacks', link: 'cookbook/builder-stacks/' },
                                { label: 'Advanced Custom Tools', link: 'cookbook/building-tools/' },
                                { label: 'Custom Strategies', link: 'cookbook/custom-strategies/' },
                                { label: 'Multi-Agent Patterns', link: 'cookbook/multi-agent-patterns/' },
                                { label: 'Workspace-Scoped Coding Agent', link: 'cookbook/workspace-and-skills/' },
                                { label: 'Composition Recipes', link: 'cookbook/composition-recipes/' },
                                { label: 'Judgment Recipes', link: 'cookbook/judgment-recipes/' },
                            ],
                        },
                        {
                            label: 'Run, test and ship',
                            collapsed: true,
                            items: [
                                { label: 'Streaming Responses', link: 'cookbook/streaming-responses/' },
                                { label: 'Status Display (TUI)', link: 'cookbook/status-display/' },
                                { label: 'Error Handling & Resilience', link: 'cookbook/error-handling/' },
                                { label: 'Observability & Metrics', link: 'cookbook/observability-metrics/' },
                                { label: 'Testing Agents', link: 'cookbook/testing-agents/' },
                                { label: 'Production Deployment', link: 'cookbook/production-deployment/' },
                            ],
                        },
                    ],
                },
                {
                    label: 'Help & More',
                    collapsed: true,
                    // The Examples Catalog and Telemetry are reference pages:
                    // they are listed under Reference > Project, and the
                    // overview links both.
                    items: [
                        { label: 'Overview', link: 'guides/help/' },
                        {
                            label: 'Troubleshooting',
                            link: 'guides/troubleshooting/',
                        },
                        {
                            label: 'Interactive Playground',
                            link: 'guides/playground/',
                        },
                        { label: 'Contributing', link: 'guides/contributing/' },
                        { label: 'FAQ', link: 'guides/faq/' },
                        // Release notes sit in two groups so neither passes
                        // nine entries. When a release is added, move the
                        // oldest entry of "What's New" down to "Earlier releases".
                        {
                            label: "What's New",
                            collapsed: true,
                            items: [
                                { label: 'Latest', link: 'guides/whats-new/' },
                                { label: 'v0.23', link: 'guides/whats-new/v0-23/' },
                                { label: 'v0.22', link: 'guides/whats-new/v0-22/' },
                                { label: 'v0.21', link: 'guides/whats-new/v0-21/' },
                                { label: 'v0.20', link: 'guides/whats-new/v0-20/' },
                                { label: 'v0.20 release details', link: 'guides/whats-new/v0-20-details/' },
                                { label: 'v0.20 changes by area', link: 'guides/whats-new/v0-20-by-area/' },
                                { label: 'v0.20 other changes', link: 'guides/whats-new/v0-20-other-changes/' },
                            ],
                        },
                        {
                            label: 'Earlier releases',
                            collapsed: true,
                            items: [
                                { label: 'v0.19', link: 'guides/whats-new/v0-19/' },
                                { label: 'v0.19 release details', link: 'guides/whats-new/v0-19-details/' },
                                { label: 'v0.18', link: 'guides/whats-new/v0-18/' },
                                { label: 'v0.17', link: 'guides/whats-new/v0-17/' },
                                { label: 'v0.15 and v0.16', link: 'guides/whats-new/v0-15-to-v0-16/' },
                                { label: 'v0.13 and v0.14', link: 'guides/whats-new/v0-13-to-v0-14/' },
                                { label: 'v0.11 and v0.12', link: 'guides/whats-new/v0-11-to-v0-12/' },
                                { label: 'v0.5 to v0.10', link: 'guides/whats-new/v0-5-to-v0-10/' },
                            ],
                        },
                    ],
                },
                {
                    label: 'Reference',
                    collapsed: true,
                    // Every reference page is listed here, and only here; the
                    // other groups link to it from their overview pages.
                    items: [
                        { label: 'Overview', link: 'reference/' },
                        { label: 'Glossary', link: 'reference/glossary/' },
                        { label: 'Cheatsheet', link: 'reference/cheatsheet/' },
                        {
                            label: 'Builder API',
                            collapsed: true,
                            items: [
                                { label: 'Overview', link: 'reference/builder-api/' },
                                { label: 'Core, Model and Profiles', link: 'reference/builder-api/core-and-model/' },
                                { label: 'Reasoning, Tools and Skills', link: 'reference/builder-api/reasoning-and-tools/' },
                                { label: 'Memory, Learning and Context', link: 'reference/builder-api/memory-and-context/' },
                                { label: 'Safety, Quality and Approval', link: 'reference/builder-api/safety-and-quality/' },
                                { label: 'Limits, Cost and Resilience', link: 'reference/builder-api/limits-cost-resilience/' },
                                { label: 'Observability, Lifecycle and Testing', link: 'reference/builder-api/observability-and-lifecycle/' },
                                { label: 'Multi-Agent, MCP and Gateway', link: 'reference/builder-api/integrations/' },
                            ],
                        },
                        {
                            // What build() returns: the agent and its result.
                            label: 'Agent API',
                            collapsed: true,
                            items: [
                                { label: 'Running and Streaming', link: 'reference/builder-api/agent-runtime/' },
                                { label: 'Chat, Sessions and Run Control', link: 'reference/builder-api/agent-sessions-and-control/' },
                                { label: 'AgentResult and Debrief', link: 'reference/builder-api/agent-result/' },
                            ],
                        },
                        {
                            label: 'Configuration',
                            collapsed: true,
                            items: [
                                { label: 'Configuration Reference', link: 'reference/configuration/' },
                                { label: 'Builder Method Defaults', link: 'reference/builder-defaults/' },
                                { label: 'Portable Agent File', link: 'reference/agent-file/' },
                            ],
                        },
                        {
                            label: 'Compose and harness',
                            collapsed: true,
                            items: [
                                { label: 'Compose API', link: 'reference/compose-api/' },
                                { label: 'Harness Tag Reference', link: 'reference/harness-tags/' },
                            ],
                        },
                        {
                            label: 'Rax CLI',
                            collapsed: true,
                            items: [
                                { label: 'Overview', link: 'guides/cli-artisan/' },
                                { label: 'Command Reference', link: 'reference/cli/' },
                                { label: 'rax run', link: 'reference/cli/run/' },
                                { label: 'rax serve', link: 'reference/cli/serve/' },
                                { label: 'rax deploy', link: 'reference/cli/deploy/' },
                                { label: 'rax keys', link: 'reference/cli/keys/' },
                                { label: 'rax policy & trust', link: 'reference/cli/policy-and-trust/' },
                                { label: 'rax diagnose', link: 'reference/cli/diagnose/' },
                            ],
                        },
                        {
                            label: 'Project',
                            collapsed: true,
                            items: [
                                { label: 'API Stability & Versioning', link: 'reference/stability/' },
                                { label: 'Telemetry', link: 'telemetry/' },
                                { label: 'Examples Catalog', link: 'guides/examples/' },
                            ],
                        },
                    ],
                },
            ],
        }),
    ],
})

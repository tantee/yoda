import { fileURLToPath } from 'node:url'
import vuetify, { transformAssetUrls } from 'vite-plugin-vuetify'

export default defineNuxtConfig({
  compatibilityDate: '2025-07-15',
  ssr: false,
  devtools: { enabled: false },
  app: {
    head: {
      // The Thai 400 face is on every page (proposal §3.2: preload that one file only).
      link: [
        { rel: 'preload', href: '/fonts/ibm-plex-sans-thai-thai-400-normal.woff2', as: 'font', type: 'font/woff2', crossorigin: '' },
        // The static mark (docs/design/jedi-touch.md), the same whether fun mode is on or off.
        { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' },
      ],
    },
  },
  modules: [
    '@nuxtjs/i18n',
    // Design mockups (docs/design/task-views-proposal.md): /_mockups/... pages with sample data and no sign-in, for
    // screenshots. Registered by `nuxt dev` only, never in a build.
    (_options, nuxt) => {
      if (!nuxt.options.dev) return
      nuxt.hook('pages:extend', (pages) => {
        // 1.88: System settings → Sign-in → Directory (AD/LDAP) with sample values.
        pages.push({
          name: 'mockup-directory',
          path: '/_mockups/directory/:view?',
          file: fileURLToPath(new URL('./app/mockups/directory/DirectoryMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        pages.push({
          name: 'mockup-task-views',
          path: '/_mockups/task-views/:view?',
          file: fileURLToPath(new URL('./app/mockups/task-views/TaskViewsMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        pages.push({
          name: 'mockup-task-page',
          path: '/_mockups/task-page/:view?',
          file: fileURLToPath(new URL('./app/mockups/task-page/TaskPageMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        pages.push({
          name: 'mockup-progress',
          path: '/_mockups/progress/:view?',
          file: fileURLToPath(new URL('./app/mockups/progress/ProgressMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        // docs/design/phase-coordinator-proposal.md
        pages.push({
          name: 'mockup-coordinator',
          path: '/_mockups/coordinator/:view?',
          file: fileURLToPath(new URL('./app/mockups/coordinator/CoordinatorMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        // The phase coordinator as built (phase A): the real board and settings card with sample data.
        pages.push({
          name: 'mockup-coordinator-built',
          path: '/_mockups/coordinator-built/:view?',
          file: fileURLToPath(new URL('./app/mockups/coordinator/BuiltMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        // docs/design/staff-management-proposal.md, phase 1: the real staff directory pages with sample data.
        pages.push({
          name: 'mockup-staff',
          path: '/_mockups/staff/:view?',
          file: fileURLToPath(new URL('./app/mockups/staff/StaffMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        // Phase 2: the skill registry, the catalogue and the assessment cycles with sample data.
        pages.push({
          name: 'mockup-competency',
          path: '/_mockups/competency/:view?',
          file: fileURLToPath(new URL('./app/mockups/competency/CompetencyMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        pages.push({
          name: 'mockup-topic-agenda',
          path: '/_mockups/topic-agenda/:view/:id',
          file: fileURLToPath(new URL('./app/mockups/topic-agenda/TopicAgendaMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        // docs/design/requirements-workspace.md, phase 1 as built: the real workspace screen with sample data.
        pages.push({
          name: 'mockup-workspace',
          path: '/_mockups/workspace/:view?',
          file: fileURLToPath(new URL('./app/mockups/workspace/WorkspaceMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        // 1.95.1: workspace documents with their diagrams drawn, and turning the design workspace on (older items).
        pages.push({
          name: 'mockup-doc-diagrams',
          path: '/_mockups/doc-diagrams/:view?',
          file: fileURLToPath(new URL('./app/mockups/doc-diagrams/DocDiagramsMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        // docs/design/requirements-workspace.md, phase 3 as built: the real design workspace screen with sample data.
        pages.push({
          name: 'mockup-design',
          path: '/_mockups/design/:view?',
          file: fileURLToPath(new URL('./app/mockups/workspace/DesignMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        // docs/design/request-triage.md, phase A: the real Requests tab, the to-do card and My requests with sample data.
        pages.push({
          name: 'mockup-request-inbox',
          path: '/_mockups/request-inbox/:view?',
          file: fileURLToPath(new URL('./app/mockups/request-inbox/RequestInboxMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        // 1.100.1: the UI mockup gallery, its viewer and the clickable prototype page with sample screenshots.
        pages.push({
          name: 'mockup-mockup-viewer',
          path: '/_mockups/mockup-viewer/:view?/:id?',
          file: fileURLToPath(new URL('./app/mockups/mockup-viewer/MockupViewerMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        // 1.120.0: the one-page Add server at each stage, with sample data.
        pages.push({
          name: 'mockup-add-server',
          path: '/_mockups/add-server/:view?',
          file: fileURLToPath(new URL('./app/mockups/add-server/AddServerMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        pages.push({
          name: 'mockup-add-server-asset',
          path: '/_mockups/add-server-asset/:state/:id',
          file: fileURLToPath(new URL('./app/mockups/add-server/AssetMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        // docs/design/project-tabs-consolidation.md: the real project page with its seven sections.
        pages.push({
          name: 'mockup-project-tabs',
          path: '/_mockups/project-tabs/:id',
          file: fileURLToPath(new URL('./app/mockups/project-tabs/ProjectTabsMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        // 1.117.39: the real infrastructure pages and dialogs with sample data (form spacing checks).
        pages.push({
          name: 'mockup-infra',
          path: '/_mockups/infra/:view/:id',
          file: fileURLToPath(new URL('./app/mockups/infra/InfraMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        // 1.121.2: the screens with a button beside a field that no other mockup shows (test/fieldHeight.test.ts).
        pages.push({
          name: 'mockup-form-rows',
          path: '/_mockups/form-rows/:view',
          file: fileURLToPath(new URL('./app/mockups/form-rows/FormRowsMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        // docs/design/knowledge-refresh.md: the real Knowledge tab with proposals to decide on and a design document.
        pages.push({
          name: 'mockup-knowledge',
          path: '/_mockups/knowledge/:view?',
          file: fileURLToPath(new URL('./app/mockups/knowledge/KnowledgeMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
        pages.push({
          name: 'mockup-project-bots',
          path: '/_mockups/project-bots/:view?',
          file: fileURLToPath(new URL('./app/mockups/project-bots/ProjectBotsMockup.vue', import.meta.url)),
          meta: { layout: false },
        })
      })
    },
    // Tree-shaken Vuetify: only the components and directives the templates use are bundled.
    // Styles compile from SASS with the design settings (fonts, type scale, no uppercase).
    (_options, nuxt) => {
      nuxt.hooks.hook('vite:extendConfig', (config) => {
        const styles = { configFile: fileURLToPath(new URL('./app/assets/vuetify-settings.scss', import.meta.url)) }
        // vite-plugin-vuetify is typed against a newer Vite than Nuxt's; the plugin objects are compatible.
        config.plugins?.push(vuetify({ autoImport: true, styles }) as unknown as NonNullable<typeof config.plugins>[number])
      })
    },
  ],
  // Never framed (clickjacking an Approve on the extension page): every path, so a case variant such as
  // /EXTENSION/connect (Vue Router ignores case, Nitro does not) is covered too; the portal is never embedded.
  routeRules: {
    // img-src: no image from another host is ever loaded (Markdown images are off, diagrams are cleaned; security
    // review of #176, B1). The portal's own pictures are same-origin, blob: (attachments) or data: (QR codes).
    // font-src: the fonts are self-hosted (assets/fonts.css); no style can fetch a font from elsewhere.
    // script-src and base-uri are added per page by server/plugins/csp.ts (security review of #189, L2):
    // the page's inline scripts and the mock frame's runtime are allowed by hash (the runtime config differs per install).
    '/**': { headers: { 'Content-Security-Policy': "frame-ancestors 'none'; img-src 'self' data: blob:; font-src 'self' data:", 'X-Frame-Options': 'DENY' } },
    '/extension/**': { headers: { 'Content-Security-Policy': "frame-ancestors 'none'; img-src 'self' data: blob:; font-src 'self' data:", 'X-Frame-Options': 'DENY' } },
  },
  hooks: {
    // Errors other than a browser's page never quote the address (server/error.ts); then Nuxt's own handler.
    'nitro:config': (nitro) => {
      nitro.errorHandler = [fileURLToPath(new URL('./server/error.ts', import.meta.url)), ...[nitro.errorHandler ?? []].flat()]
    },
  },
  css: ['~/assets/fonts.css', '@mdi/font/css/materialdesignicons.css', 'vuetify/styles', '~/assets/main.css'],
  build: { transpile: ['vuetify'] },
  vite: { vue: { template: { transformAssetUrls } } },
  devServer: { port: Number(process.env.PORTAL_PORT ?? 3000) },
  runtimeConfig: {
    // Server-only; override at runtime with NUXT_CORE_URL (used by server/routes/api proxy).
    coreUrl: process.env.CORE_URL ?? 'http://localhost:4000',
    // Deprecated overrides, all '' by default: the portal reads sign-in, the org line and its links from core's
    // GET /api/public-config (settings, §5.6). A non-empty NUXT_PUBLIC_* value still wins (dev keeps its .env).
    public: {
      keycloakUrl: '',
      keycloakRealm: '',
      keycloakClientId: '',
      // Setup docs linked from the Runners page (NUXT_PUBLIC_RUNNER_DOCS_URL; core's default: the README's Runners).
      runnerDocsUrl: '',
      // The LINE Official Account's add-friend link, shown when linking LINE (NUXT_PUBLIC_LINE_ADD_FRIEND_URL).
      lineAddFriendUrl: '',
      // A line at the foot of the side menu, e.g. the department or hospital name (NUXT_PUBLIC_ORG_LINE).
      orgLine: '',
    },
  },
  i18n: {
    defaultLocale: 'th',
    strategy: 'no_prefix',
    locales: [
      { code: 'th', name: 'ไทย', file: 'th.json' },
      { code: 'en', name: 'English', file: 'en.json' },
    ],
    detectBrowserLanguage: false,
  },
})

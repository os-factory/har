// @ts-check
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import { socialLinks } from './src/components/docs/social-links.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const legacyDocPaths = [
	'getting-started/introduction',
	'getting-started/installation',
	'getting-started/quick-start',
	'getting-started/concepts',
	'guides/agent-workflow',
	'guides/profiles',
	'guides/stages',
	'guides/plugins',
	'guides/agent-integrations',
	'guides/skill-pack-compatibility',
	'guides/verification',
	'guides/mission-control',
	'guides/upgrading',
	'reference/cli',
	'reference/mcp',
	'reference/harness-files',
	'reference/environment',
	'project/architecture',
	'project/contributing',
	'project/faq',
];

/** @type {Record<string, string>} */
const redirects = Object.fromEntries(
	legacyDocPaths.map((slug) => [`/${slug}`, `/docs/${slug}/`]),
);
// The docs landing was consolidated into the Introduction; send /docs there.
redirects['/docs'] = '/docs/getting-started/introduction/';
redirects['/enterprise'] = 'https://harhq.com/';
// Old /plugins links: a bundled plugin goes to its own page, anything else to the overview.
redirects['/plugins'] = '/docs/guides/plugins/';
redirects['/plugins/kerno'] = '/docs/guides/plugins/';
for (const slug of ['playwright', 'cypress', 'rocketsim', 'gitleaks', 'trivy', 'semgrep']) {
	redirects[`/plugins/${slug}`] = `/docs/guides/plugins/${slug}/`;
}
redirects['/docs/project/road-to-1-0'] = '/blog/har-1-0-0/';
redirects['/docs/project/road-to-1-0/'] = '/blog/har-1-0-0/';

export default defineConfig({
	site: 'https://harproject.dev',
	base: '/',
	devToolbar: { enabled: false },
	redirects,
	integrations: [
		starlight({
			title: 'HAR',
			description:
				'HAR is an open-source agent harness — CLI and MCP server — for multi-agent coding workflows. Isolated worktrees, deterministic verification, and software-factory observability.',
			logo: {
				src: './public/assets/har-logo.png',
				alt: 'HAR',
				replacesTitle: true,
			},
			favicon: '/assets/har-logo.png',
			customCss: [
				'@fontsource-variable/geist/index.css',
				'@fontsource-variable/geist-mono/index.css',
				'./src/styles/custom.css',
			],
			components: {
				// Unify the light/dark toggle with the marketing site (shared
				// `har-theme` key, default dark) — theme mechanism only.
				ThemeProvider: './src/components/docs/ThemeProvider.astro',
				ThemeSelect: './src/components/docs/ThemeSelect.astro',
				// Adds theme-aware Mermaid rendering (lazy-loaded per page).
				Head: './src/components/docs/Head.astro',
				// Point the logo at the docs home instead of the marketing root.
				SiteTitle: './src/components/docs/SiteTitle.astro',
				// harproject.dev link + GitHub button on the header's right.
				SocialIcons: './src/components/docs/SocialIcons.astro',
				// Sidebar section name above the page title.
				PageTitle: './src/components/docs/PageTitle.astro',
			},
			disable404Route: true,
			// Shell snippets render as plain code panels, without an empty terminal title bar.
			expressiveCode: { defaultProps: { frame: 'code' } },
			social: socialLinks,
			editLink: {
				baseUrl: 'https://github.com/os-factory/har/edit/main/docs/',
			},
			lastUpdated: true,
			sidebar: [
				{
					label: 'Start here',
					items: [
						{ label: 'Introduction', slug: 'docs/getting-started/introduction' },
						{ label: 'Installation', slug: 'docs/getting-started/installation' },
						{ label: 'Quick start', slug: 'docs/getting-started/quick-start' },
						{ label: 'Core concepts', slug: 'docs/getting-started/concepts' },
					],
				},
				{
					label: 'Guides',
					items: [
						{ label: 'Agent workflow', slug: 'docs/guides/agent-workflow' },
						{ label: 'Customization contract', slug: 'docs/guides/customization' },
						{ label: 'Profiles & configuration', slug: 'docs/guides/profiles' },
						{ label: 'Stages & artifacts', slug: 'docs/guides/stages' },
						{
							label: 'Plugins',
							collapsed: true,
							items: [
								{ label: 'Overview', slug: 'docs/guides/plugins' },
								// One page per bundled plugin: a new plugin adds its page, not a line here.
								{ autogenerate: { directory: 'docs/guides/plugins' } },
							],
						},
						{ label: 'Local plugins', slug: 'docs/guides/local-plugins' },
						{ label: 'Agent integrations', slug: 'docs/guides/agent-integrations' },
						{ label: 'Docker Sandboxes', slug: 'docs/guides/docker-sandboxes' },
						{ label: 'Skill-pack compatibility', slug: 'docs/guides/skill-pack-compatibility' },
						{ label: 'Verification pipelines', slug: 'docs/guides/verification-pipelines' },
						{ label: 'Factory lines (2.17 and earlier)', slug: 'docs/guides/factory-lines' },
						{ label: 'Verification & commit gate', slug: 'docs/guides/verification' },
						{ label: 'Mission Control', slug: 'docs/guides/mission-control' },
						{ label: 'Terminal UI (har tui)', slug: 'docs/guides/terminal-ui' },
						{ label: 'Usage attribution', slug: 'docs/guides/usage-attribution' },
						{ label: 'Langfuse', slug: 'docs/guides/langfuse' },
						{ label: 'Any OTLP backend', slug: 'docs/guides/otlp-backends' },
						{ label: 'Factory Commits proofs', slug: 'docs/guides/factory-commits' },
						{ label: 'Eject', slug: 'docs/guides/eject' },
						{ label: 'Upgrade a harness', slug: 'docs/guides/upgrading' },
						{ label: 'Upgrading to 2.0', slug: 'docs/guides/upgrading-to-2-0' },
						{ label: 'Migrating to 1.0', slug: 'docs/guides/migrating-to-1-0' },
					],
				},
				{
					label: 'Reference',
					items: [
						{ label: 'CLI', slug: 'docs/reference/cli' },
						{ label: 'Doctor', slug: 'docs/reference/doctor' },
						{ label: 'MCP tools', slug: 'docs/reference/mcp' },
						{ label: 'Harness files', slug: 'docs/reference/harness-files' },
						{ label: 'Environment variables', slug: 'docs/reference/environment' },
					],
				},
				{
					label: 'Project',
					items: [
						{ label: 'Where HAR is going', slug: 'docs/project/where-har-is-going' },
						{ label: 'Architecture', slug: 'docs/project/architecture' },
						{ label: 'HAR 1.0.0', link: '/blog/har-1-0-0/' },
						{ label: 'Contributing', slug: 'docs/project/contributing' },
						{ label: 'FAQ', slug: 'docs/project/faq' },
					],
				},
			],
		}),
	],
	vite: {
		resolve: {
			alias: {
				'@assets': path.join(repoRoot, 'assets'),
				'@saas-har-results': path.join(repoRoot, 'benchmarks/saas-har/paper/results-public.json'),
			},
		},
	},
});

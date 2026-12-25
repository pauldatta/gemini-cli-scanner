import { defineConfig } from 'vitepress'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const pkg = JSON.parse(readFileSync(resolve(__dirname, '../../package.json'), 'utf-8'))

export default defineConfig({
  title: 'gemini-cli-scanner',
  description: 'Zero-dependency security, maturity, and ecosystem auditor for AI coding tools.',
  base: '/gemini-cli-scanner/',

  head: [
    ['link', { rel: 'icon', href: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text y=".9em" font-size="90">G</text></svg>' }],
    ['meta', { property: 'og:title', content: 'gemini-cli-scanner' }],
    ['meta', { property: 'og:description', content: 'Zero-dependency security, maturity, and ecosystem auditor for AI coding tools.' }],
  ],

  themeConfig: {
    logo: undefined,
    siteTitle: 'gemini-cli-scanner',

    nav: [
      { text: 'Guide', link: '/guide/quick-start' },
      { text: 'Dashboard', link: '/guide/dashboard' },
      { text: 'Reference', link: '/reference/scanning' },
      { text: 'v4.0 changes', link: '/guide/v4-enhancements' },
      {
        text: `v${pkg.version}`,
        items: [
          { text: 'What changed in v4.0', link: '/guide/v4-enhancements' },
          { text: 'Changelog', link: 'https://github.com/pauldatta/gemini-cli-scanner/blob/main/CHANGELOG.md' },
          { text: 'npm', link: 'https://www.npmjs.com/package/gemini-cli-scanner' },
        ]
      }
    ],

    sidebar: [
      {
        text: 'Guide',
        items: [
          { text: 'Quick start', link: '/guide/quick-start' },
          { text: 'For teams', link: '/guide/teams' },
          { text: 'Team dashboard', link: '/guide/dashboard' },
          { text: 'What changed in v4.0', link: '/guide/v4-enhancements' },
        ]
      },
      {
        text: 'Reference',
        items: [
          { text: 'What gets scanned', link: '/reference/scanning' },
          { text: 'CLI and TUI', link: '/reference/cli-tui' },
          { text: 'Advisory engine', link: '/reference/advisory-engine' },
          { text: 'Skill suggestions', link: '/reference/skill-suggestions' },
        ]
      },
    ],

    socialLinks: [
      { icon: 'github', link: 'https://github.com/pauldatta/gemini-cli-scanner' },
    ],

    search: {
      provider: 'local',
    },

    editLink: {
      pattern: 'https://github.com/pauldatta/gemini-cli-scanner/edit/main/docs/:path',
      text: 'Edit this page on GitHub',
    },

    footer: {
      message: 'Released under the Apache-2.0 License.',
    },
  },
})

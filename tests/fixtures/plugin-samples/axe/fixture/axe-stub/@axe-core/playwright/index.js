// Stand-in for @axe-core/playwright 4.14.1 in the axe plugin samples. Same builder
// API (include, exclude, withTags, withRules, disableRules, analyze) and result
// shape. Instead of axe-core it matches five rules (and one needs-review result) on the page HTML; ids, impacts,
// tags and texts are what real axe-core 4.14.1 reports for the sample pages.
// Selectors: an #id or a tag name, enough for the samples.
const RULES = [
  {
    id: 'image-alt', impact: 'critical',
    tags: ['cat.text-alternatives', 'wcag2a', 'wcag111', 'section508', 'section508.22.a', 'TTv5', 'TT7.a', 'TT7.b', 'EN-301-549', 'EN-9.1.1.1', 'ACT', 'RGAAv4', 'RGAA-1.1.1'],
    description: 'Ensure <img> elements have alternative text or a role of none or presentation',
    help: 'Images must have alternative text', target: 'img',
    find: (html) => html.match(/<img\b(?![^>]*\balt=)[^>]*>/g),
  },
  {
    id: 'link-name', impact: 'serious',
    tags: ['cat.name-role-value', 'wcag2a', 'wcag244', 'wcag412', 'section508', 'section508.22.a', 'TTv5', 'TT6.a', 'EN-301-549', 'EN-9.2.4.4', 'EN-9.4.1.2', 'ACT', 'RGAAv4', 'RGAA-6.2.1'],
    description: 'Ensure links have discernible text',
    help: 'Links must have discernible text', target: 'a',
    find: (html) => html.match(/<a\b[^>]*>\s*<\/a>/g),
  },
  {
    id: 'color-contrast', impact: 'serious',
    tags: ['cat.color', 'wcag2aa', 'wcag143', 'TTv5', 'TT13.c', 'EN-301-549', 'EN-9.1.4.3', 'ACT', 'RGAAv4', 'RGAA-3.2.1'],
    description: 'Ensure the contrast between foreground and background colors meets WCAG 2 AA minimum contrast ratio thresholds',
    help: 'Elements must meet minimum color contrast ratio thresholds', target: 'p',
    find: (html) => html.match(/<p\b[^>]*style="color:#bbbbbb[^"]*"[^>]*>[^<]*<\/p>/g),
    // Text over a background image: axe can't compute the contrast and asks for a review.
    review: (html) => html.match(/<p\b[^>]*style="background-image:[^"]*"[^>]*>[^<]*<\/p>/g),
  },
  {
    id: 'region', impact: 'moderate',
    tags: ['cat.keyboard', 'best-practice', 'RGAAv4', 'RGAA-9.2.1'],
    description: 'Ensure all page content is contained by landmarks',
    help: 'All page content should be contained by landmarks', target: 'p',
    find: (html) => html.replace(/<main\b[\s\S]*?<\/main>/g, '').match(/<p\b[^>]*>[^<]*<\/p>/g),
  },
  {
    id: 'empty-table-header', impact: 'minor',
    tags: ['cat.name-role-value', 'best-practice'],
    description: 'Ensure table headers have discernible text',
    help: 'Table header text should not be empty', target: 'th:nth-child(1)',
    find: (html) => html.match(/<th>\s*<\/th>/g),
  },
];

// Outer HTML of the elements a simple selector (#id or tag) matches.
const blockRe = (sel) => (sel.startsWith('#')
  ? new RegExp(`<(\\w+)\\b[^>]*\\bid="${sel.slice(1)}"[^>]*>[\\s\\S]*?</\\1>`, 'g')
  : new RegExp(`<${sel}\\b[^>]*>[\\s\\S]*?</${sel}>`, 'g'));

class AxeBuilder {
  constructor({ page, axeSource }) {
    this.page = page;
    this.axeSource = axeSource || '';
    this.includes = [];
    this.excludes = [];
    this.option = {};
  }
  include(selector) { this.includes.push(selector); return this; }
  exclude(selector) { this.excludes.push(selector); return this; }
  withRules(rules) { this.option.runOnly = { type: 'rule', values: [].concat(rules) }; return this; }
  withTags(tags) { this.option.runOnly = { type: 'tag', values: [].concat(tags) }; return this; }
  disableRules(rules) {
    this.option.rules = {};
    for (const rule of [].concat(rules)) this.option.rules[rule] = { enabled: false };
    return this;
  }
  async analyze() {
    let html = this.page.html;
    if (this.includes.length) html = this.includes.flatMap((s) => html.match(blockRe(s)) || []).join('\n');
    for (const s of this.excludes) html = html.replace(blockRe(s), '');
    const runOnly = this.option.runOnly;
    const runs = (r) => (!runOnly || (runOnly.type === 'rule' ? runOnly.values.includes(r.id) : r.tags.some((t) => runOnly.values.includes(t))))
      && !(this.option.rules && this.option.rules[r.id] && this.option.rules[r.id].enabled === false);
    const version = (this.axeSource.match(/axe v([\d.]+)/) || [])[1] || 'unknown';
    const violations = [];
    const incomplete = [];
    const report = (list, r, found) => {
      if (!found || !found.length) return;
      list.push({
        id: r.id, impact: r.impact, tags: r.tags, description: r.description, help: r.help,
        helpUrl: `https://dequeuniversity.com/rules/axe/4.14/${r.id}?application=playwright`,
        nodes: found.map((h) => ({ any: [], all: [], none: [], impact: r.impact, html: h, target: [r.target], failureSummary: `Fix any of the following:\n  ${r.help}` })),
      });
    };
    for (const r of RULES.filter(runs)) {
      report(violations, r, r.find(html));
      if (r.review) report(incomplete, r, r.review(html));
    }
    return {
      testEngine: { name: 'axe-core', version },
      testRunner: { name: 'axe' },
      testEnvironment: { userAgent: 'HeadlessChrome/161.0.8219.4 (stand-in)', windowWidth: 1280, windowHeight: 720 },
      timestamp: new Date().toISOString(),
      url: this.page.url,
      toolOptions: { ...this.option, reporter: 'v1' },
      inapplicable: [],
      passes: [],
      incomplete,
      violations,
    };
  }
}

module.exports = AxeBuilder;
module.exports.AxeBuilder = AxeBuilder;
module.exports.default = AxeBuilder;

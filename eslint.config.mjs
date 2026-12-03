/* ============================================================
   LINT — a first, deliberately small pass (September review, item 20).
   The app is classic scripts with no build, so nothing ever checked
   for a name that does not exist or a variable nobody reads.
   It reads the .js and .mjs files. The scripts written inline in a few
   HTML pages (Change Log, Data Repair, Bulk Editor…) are not covered.

     no-undef        ERROR  a name used that nothing defines. This is the
                            one that is a bug every time.
     no-unused-vars  warn   reported, does not fail CI
     no-empty        warn   reported, does not fail CI (an empty catch is
                            allowed: the code uses it on purpose around
                            localStorage and optional features)

     npx eslint .          (from the repo root)
   ============================================================ */
import globals from 'globals';

/* Names the pages share through window. Each is created by one script and
   read bare by others; listing them here is what lets no-undef stay an error. */
const APP = ['UFC_Store', 'UFC_UI', 'UFC_Box', 'UFC_Staff', 'UFC_Cache', 'RATES_CATALOG', 'ExcelJS', 'XLSX', 'JSZip', 'pdfjsLib', 'Chart', 'mammoth'];

export default [
  { ignores: ['vendor/**', 'node_modules/**', 'docs/**', '**/*.min.js', 'design-system/**'] },
  {
    files: ['universal-fee-calc/**/*.js', 'exec-reporting/**/*.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'script', globals: { ...globals.browser, module: 'readonly', ...Object.fromEntries(APP.map(n => [n, 'readonly'])) } },
    rules: { 'no-undef': 'error', 'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none' }], 'no-empty': ['warn', { allowEmptyCatch: true }] },
  },
  {
    // Node code. The check scripts also carry functions that Playwright runs
    // inside the page, so they see the browser's names too.
    files: ['api/**/*.js', 'scripts/**/*.mjs', 'exec-reporting/**/*.mjs', '*.mjs'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: { ...globals.node, ...globals.browser } },
    rules: { 'no-undef': 'error', 'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none' }], 'no-empty': ['warn', { allowEmptyCatch: true }] },
  },
];

import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';

const eslintConfig = defineConfig([
    ...nextVitals,
    ...nextTs,
    // Override default ignores of eslint-config-next.
    globalIgnores([
        // Default ignores of eslint-config-next:
        '.next/**',
        'out/**',
        'build/**',
        'next-env.d.ts',
        // Prisma generates this independent MySQL client during CI/build.
        'src/generated/newapi-readonly/**',
        // Codex skills are standalone tooling with their own runtime/style.
        '.codex/**',
        // Claude task metadata and nested worktrees are standalone tooling/state.
        '.claude/**',
        // Supplier new-api fork is local reference source, not Portal code.
        'new-api-custom-full/**',
        // Git submodules:
        'vendor/**',
        // Vendored new-api web pricing feature (AGPL, upstream style) — see src/vendor/newapi-web/NOTICE.md
        'src/vendor/**',
    ]),
    {
        files: ['**/*.{js,jsx,ts,tsx,mjs}'],
        rules: {
            // React Compiler is not enabled in next.config.ts. Keep compiler
            // compatibility diagnostics visible without failing the CI lint
            // gate for otherwise valid React 19 code. Promote these back to
            // errors when reactCompiler is deliberately enabled.
            'react-hooks/immutability': 'warn',
            'react-hooks/preserve-manual-memoization': 'warn',
            'react-hooks/purity': 'warn',
            'react-hooks/set-state-in-effect': 'warn',
            'react-hooks/static-components': 'warn',
        },
    },
    {
        files: ['deploy/toonflow/*.cjs', 'integrations/toonflow/*.cjs'],
        rules: { '@typescript-eslint/no-require-imports': 'off' },
    },
]);

export default eslintConfig;

#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SHARED_SRC_ROOT = path.join(ROOT, 'packages', 'shared', 'src');

const REQUIRED_AGENT_DOCS = [
  'AGENTS.md',
  'CLAUDE.md',
  '.cursorrules',
  '.agents/rules/architecture-and-tasks.md',
  'packages/shared/AGENTS.md',
  'apps/api/AGENTS.md',
  'apps/web/src/viewport/AGENTS.md',
  'apps/web/src/features/AGENTS.md',
  'docs/TEAM_PLAN.md',
  'docs/contracts/DATA_AND_EVENTS.md',
  'docs/tasks/STREAM_A_BACKEND.md',
  'docs/tasks/STREAM_B_3D_VIEWPORT.md',
  'docs/tasks/STREAM_C_COLLAB_UI.md',
];

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (/\.(ts|tsx|mjs)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function extractImports(sourceText) {
  const imports = [];
  const staticRegex = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  let match;
  while ((match = staticRegex.exec(sourceText)) !== null) {
    imports.push(match[1]);
  }
  const dynamicRegex = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((match = dynamicRegex.exec(sourceText)) !== null) {
    imports.push(match[1]);
  }
  return imports;
}

const violations = [];

// 1. Verify all AI-Agent-First documentation & hierarchical rules exist
for (const relDoc of REQUIRED_AGENT_DOCS) {
  const absDoc = path.join(ROOT, relDoc);
  if (!fs.existsSync(absDoc) || fs.statSync(absDoc).size < 50) {
    violations.push(
      `[AGENT-DOC-MISSING] Required AI Agent context file "${relDoc}" is missing or empty.`,
    );
  }
}

// 2. Scan source files for Architectural Rules R1-R6
const sourceFiles = [
  ...walkFiles(path.join(ROOT, 'packages')),
  ...walkFiles(path.join(ROOT, 'apps')),
];

for (const absFile of sourceFiles) {
  const relFile = path.relative(ROOT, absFile).replaceAll('\\', '/');
  const content = fs.readFileSync(absFile, 'utf8');
  const imports = extractImports(content);

  // R1: shared-is-pure (no external packages and no relative path traversal escaping packages/shared/src/)
  if (relFile.startsWith('packages/shared/src/')) {
    for (const imp of imports) {
      if (!imp.startsWith('.')) {
        violations.push(
          `[R1:shared-is-pure] "${relFile}" imports external module "${imp}". @spriter/shared must be pure TypeScript.`,
        );
      } else {
        const resolvedTarget = path.resolve(path.dirname(absFile), imp);
        const relToSharedSrc = path.relative(SHARED_SRC_ROOT, resolvedTarget);
        if (relToSharedSrc.startsWith('..') || path.isAbsolute(relToSharedSrc)) {
          violations.push(
            `[R1:shared-is-pure] "${relFile}" uses relative path traversal "${imp}" escaping packages/shared/src/.`,
          );
        }
      }
    }
  }

  // R2: no-cross-app & no-deep-relative into packages/shared
  if (relFile.startsWith('apps/web/') || relFile.startsWith('apps/api/')) {
    for (const imp of imports) {
      const normalizedImp = imp.replaceAll('\\', '/');
      if (normalizedImp.includes('packages/shared')) {
        violations.push(
          `[R2:no-deep-relative] "${relFile}" uses relative path "${imp}" into packages/shared. Import from "@spriter/shared" instead.`,
        );
      }
      if (
        relFile.startsWith('apps/web/') &&
        (normalizedImp.includes('apps/api') || normalizedImp.startsWith('@spriter/api'))
      ) {
        violations.push(
          `[R2:no-cross-app] "${relFile}" imports backend module "${imp}". Share contracts via "@spriter/shared".`,
        );
      }
      if (
        relFile.startsWith('apps/api/') &&
        (normalizedImp.includes('apps/web') || normalizedImp.startsWith('@spriter/web'))
      ) {
        violations.push(
          `[R2:no-cross-app] "${relFile}" imports frontend module "${imp}". Share contracts via "@spriter/shared".`,
        );
      }
    }
  }

  // R3: domain-is-pure (in apps/api/src/modules/*/domain/)
  if (/^apps\/api\/src\/modules\/[^/]+\/domain\//.test(relFile)) {
    for (const imp of imports) {
      const normalizedImp = imp.replaceAll('\\', '/');
      const resolvedRel = normalizedImp.startsWith('.')
        ? path.relative(ROOT, path.resolve(path.dirname(absFile), normalizedImp)).replaceAll('\\', '/')
        : normalizedImp;
      if (
        normalizedImp.includes('/http/') ||
        normalizedImp.includes('/adapters/') ||
        resolvedRel.includes('/http/') ||
        resolvedRel.includes('/adapters/') ||
        normalizedImp === 'fastify' ||
        normalizedImp === 'pg' ||
        normalizedImp === 'socket.io' ||
        normalizedImp === 'node:http' ||
        normalizedImp === 'http'
      ) {
        violations.push(
          `[R3:domain-is-pure] "${relFile}" imports transport/adapter/infra module "${imp}". Use ports.ts interfaces instead.`,
        );
      }
    }
  }

  // R5: no-three-in-features (applies to features/, adapters/, and app/)
  if (
    relFile.startsWith('apps/web/src/features/') ||
    relFile.startsWith('apps/web/src/adapters/') ||
    relFile.startsWith('apps/web/src/app/')
  ) {
    for (const imp of imports) {
      if (imp === 'three' || imp.startsWith('three/') || imp.startsWith('@react-three/')) {
        violations.push(
          `[R5:no-three-in-features] "${relFile}" imports "${imp}". 3D libraries are only allowed inside apps/web/src/viewport/.`,
        );
      }
    }
  }

  // R4: viewport-features-isolated
  if (relFile.startsWith('apps/web/src/features/') || relFile.startsWith('apps/web/src/adapters/')) {
    for (const imp of imports) {
      const normalizedImp = imp.replaceAll('\\', '/');
      if (normalizedImp.includes('/viewport/') && !normalizedImp.endsWith('/viewport/bridge.ts')) {
        violations.push(
          `[R4:viewport-features-isolated] "${relFile}" imports "${imp}". Features may only communicate with Viewport via "viewport/bridge.ts".`,
        );
      }
    }
  }

  if (relFile.startsWith('apps/web/src/viewport/')) {
    for (const imp of imports) {
      const normalizedImp = imp.replaceAll('\\', '/');
      if (normalizedImp.includes('/features/') || normalizedImp.includes('/adapters/')) {
        violations.push(
          `[R4:viewport-features-isolated] "${relFile}" imports "${imp}". Viewport must not depend on 2D UI features or API adapters.`,
        );
      }
    }
  }

  // R6: single-source-business-rules (prevent re-declaring policy constants outside packages/shared)
  if (!relFile.startsWith('packages/shared/')) {
    if (/const\s+(MIN_RESOLUTION_COMMENT_LENGTH|NORMAL_VECTOR_TOLERANCE|ALLOWED_TRANSITIONS)\s*=/.test(content)) {
      violations.push(
        `[R6:single-source-business-rules] "${relFile}" re-declares domain policy constants outside @spriter/shared.`,
      );
    }
  }
}

if (violations.length > 0) {
  console.error('❌ Architecture & Agent Guardrail Check FAILED:');
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
} else {
  console.log(
    `✔ Architecture & Agent Guardrail Check PASSED (${sourceFiles.length} source files & ${REQUIRED_AGENT_DOCS.length} AI Agent docs verified).`,
  );
}

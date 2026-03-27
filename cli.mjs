#!/usr/bin/env node

/**
 * claude-fix — Community fix scripts for Claude Code bugs
 *
 * Usage:
 *   npx claude-fix conversation          Fix "400 tool use concurrency" error
 *   npx claude-fix conversation --list   List broken conversations
 *   npx claude-fix --help                Show all available fixes
 */

const args = process.argv.slice(2);
const subcommand = args.find(a => !a.startsWith('-'));

const FIXES = {
  conversation: {
    script: './fix-conversation/index.mjs',
    description: 'Fix "API Error: 400 due to tool use concurrency issues"',
    alias: ['conv', 'convo', '400'],
  },
  // Future fixes go here:
  // compact: { script: './fix-compact/index.mjs', description: '...' },
  // auth:    { script: './fix-auth/index.mjs', description: '...' },
};

function printHelp() {
  console.log('');
  console.log('\x1b[1m  claude-fix\x1b[0m — Community fix scripts for Claude Code bugs');
  console.log('');
  console.log('  \x1b[36mUsage:\x1b[0m');
  console.log('    npx claude-fix <fix-name> [options]');
  console.log('');
  console.log('  \x1b[36mAvailable fixes:\x1b[0m');
  for (const [name, fix] of Object.entries(FIXES)) {
    const aliases = fix.alias?.length ? ` (aliases: ${fix.alias.join(', ')})` : '';
    console.log(`    \x1b[33m${name}\x1b[0m${aliases}`);
    console.log(`      ${fix.description}`);
    console.log('');
  }
  console.log('  \x1b[36mExamples:\x1b[0m');
  console.log('    npx claude-fix conversation                  Auto-detect & fix');
  console.log('    npx claude-fix conversation <session-id>     Fix specific session');
  console.log('    npx claude-fix conversation --list           List broken sessions');
  console.log('    npx claude-fix conversation --dry-run <id>   Analyze without fixing');
  console.log('');
  console.log('  \x1b[36mMore info:\x1b[0m https://github.com/akzarma/claude-fixes');
  console.log('');
}

if (!subcommand || args.includes('--help') || args.includes('-h')) {
  printHelp();
  process.exit(0);
}

// Resolve alias
let fixName = subcommand;
for (const [name, fix] of Object.entries(FIXES)) {
  if (fix.alias?.includes(subcommand)) {
    fixName = name;
    break;
  }
}

const fix = FIXES[fixName];
if (!fix) {
  console.error(`\n  \x1b[31mUnknown fix: "${subcommand}"\x1b[0m\n`);
  printHelp();
  process.exit(1);
}

// Forward remaining args to the fix script
const fixArgs = args.filter(a => a !== subcommand);
process.argv = [process.argv[0], fix.script, ...fixArgs];

await import(fix.script);

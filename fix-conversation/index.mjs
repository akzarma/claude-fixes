#!/usr/bin/env node

/**
 * claude-fix-conversation
 *
 * Fixes the "API Error: 400 due to tool use concurrency issues" in Claude Code.
 *
 * Root cause: Claude Code stores conversations as a tree (parentUuid links).
 * Concurrent tool calls create branches. When linearized for the API:
 *   1. tool_results on sibling branches get lost (missing results)
 *   2. User interruptions create consecutive same-role messages
 * Both violate the Anthropic API contract -> 400 error.
 *
 * Fix: Walk the parent chain, graft missing tool_results from sibling branches,
 * merge consecutive same-role messages, rebuild with a clean linear chain.
 *
 * Usage:
 *   npx claude-fix-conversation                  # auto-detect broken conversation
 *   npx claude-fix-conversation <session-id>     # fix specific conversation
 *   npx claude-fix-conversation --list           # list broken conversations
 *   npx claude-fix-conversation --dry-run <id>   # analyze without fixing
 */

import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync, cpSync, statSync } from 'fs';
import { randomUUID } from 'crypto';
import { join, basename } from 'path';
import { homedir } from 'os';

// ── Helpers ──────────────────────────────────────────────────────────────────

const CLAUDE_DIR = join(homedir(), '.claude');
const PROJECTS_DIR = join(CLAUDE_DIR, 'projects');

const colors = {
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
};

function log(msg) { console.log(msg); }
function logOk(msg) { console.log(colors.green('  ✓ ') + msg); }
function logFix(msg) { console.log(colors.yellow('  ⚡ ') + msg); }
function logErr(msg) { console.error(colors.red('  ✗ ') + msg); }

// ── JSONL Parsing ────────────────────────────────────────────────────────────

function parseJSONL(filePath) {
  const content = readFileSync(filePath, 'utf-8');
  const lines = content.split('\n').filter(l => l.trim());
  const parsed = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      const obj = JSON.parse(lines[i]);
      obj._lineNum = i + 1;
      obj._raw = lines[i];
      parsed.push(obj);
    } catch {
      parsed.push({ _lineNum: i + 1, _raw: lines[i], _unparseable: true });
    }
  }
  return parsed;
}

// ── Diagnosis ────────────────────────────────────────────────────────────────

function diagnose(messages) {
  const byUuid = new Map();
  const toolResultByToolId = new Map();

  for (const msg of messages) {
    if (msg.uuid) byUuid.set(msg.uuid, msg);
    if (Array.isArray(msg.message?.content)) {
      for (const block of msg.message.content) {
        if (block.type === 'tool_result') {
          toolResultByToolId.set(block.tool_use_id, msg);
        }
      }
    }
  }

  // Find the last non-error assistant message
  let lastGood = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.message?.role === 'assistant' && msg.message?.content) {
      const text = Array.isArray(msg.message.content)
        ? msg.message.content.find(c => c.type === 'text')?.text || ''
        : '';
      if (!text.includes('API Error') && !text.includes('tool use concurrency')) {
        lastGood = msg;
        break;
      }
    }
  }

  if (!lastGood) return { broken: false, violations: [], lastGoodUuid: null };

  // Walk chain from last good message
  const chain = [];
  let curr = lastGood;
  let depth = 0;
  while (curr && depth < 5000) {
    chain.unshift(curr);
    if (!curr.parentUuid) break;
    curr = byUuid.get(curr.parentUuid);
    if (!curr) break;
    depth++;
  }

  // Filter to API messages and merge streaming chunks
  const apiMsgs = chain.filter(m => m.message?.role === 'user' || m.message?.role === 'assistant');
  const merged = mergeStreamingChunks(apiMsgs);

  // Check violations
  const violations = findViolations(merged, toolResultByToolId);

  return {
    broken: violations.length > 0,
    violations,
    lastGoodUuid: lastGood.uuid,
    chainLength: chain.length,
    mergedLength: merged.length,
    byUuid,
    toolResultByToolId,
    chain,
  };
}

function mergeStreamingChunks(apiMsgs) {
  const merged = [];
  for (const msg of apiMsgs) {
    const msgId = msg.message?.id;
    const role = msg.message?.role;
    const content = msg.message?.content;

    if (role === 'assistant' && msgId && merged.length > 0 &&
        merged[merged.length - 1].msgId === msgId && merged[merged.length - 1].role === 'assistant') {
      const last = merged[merged.length - 1];
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'tool_use' && !last.toolUseIds.has(block.id)) {
            last.content.push(block);
            last.toolUseIds.add(block.id);
          }
        }
      }
    } else {
      const entry = {
        role,
        msgId,
        content: Array.isArray(content) ? content.map(c => ({ ...c })) :
                 typeof content === 'string' ? [{ type: 'text', text: content }] : [],
        toolUseIds: new Set(),
        _origMsg: msg,
      };
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'tool_use') entry.toolUseIds.add(block.id);
        }
      }
      merged.push(entry);
    }
  }
  return merged;
}

function findViolations(merged, toolResultByToolId) {
  const violations = [];

  for (let i = 0; i < merged.length - 1; i++) {
    const curr = merged[i];
    const next = merged[i + 1];

    // Consecutive same role
    if (curr.role === next.role) {
      violations.push({
        type: 'consecutive_role',
        pos: i,
        role: curr.role,
        detail: `Consecutive ${curr.role} messages at position ${i}`,
      });
    }

    // Missing tool_result
    if (curr.role === 'assistant' && curr.toolUseIds.size > 0) {
      const nextResults = next.role === 'user'
        ? new Set((next.content || []).filter(c => c.type === 'tool_result').map(c => c.tool_use_id))
        : new Set();

      for (const tuId of curr.toolUseIds) {
        if (!nextResults.has(tuId)) {
          const hasBranchResult = toolResultByToolId.has(tuId);
          violations.push({
            type: 'missing_result',
            pos: i,
            toolUseId: tuId,
            toolName: curr.content.find(c => c.type === 'tool_use' && c.id === tuId)?.name,
            hasBranchResult,
            detail: `Missing tool_result for ${tuId.slice(-8)} (${hasBranchResult ? 'graftable' : 'needs synthetic'})`,
          });
        }
      }
    }
  }

  return violations;
}

// ── Fix ──────────────────────────────────────────────────────────────────────

function fix(messages, diagnosis) {
  const { lastGoodUuid, byUuid, toolResultByToolId, chain } = diagnosis;

  // Find compact boundary in chain
  const boundaryIdx = chain.findIndex(m => m.subtype === 'compact_boundary');
  const postBoundary = boundaryIdx >= 0 ? chain.slice(boundaryIdx + 1) : chain;

  // Filter to API messages, merge streaming chunks
  const apiMsgs = postBoundary.filter(m => m.message?.role === 'user' || m.message?.role === 'assistant');
  const merged = mergeStreamingChunks(apiMsgs);

  // Apply fixes
  const fixed = [];
  let fixCount = 0;
  const fixLog = [];

  for (let i = 0; i < merged.length; i++) {
    const msg = merged[i];
    const next = merged[i + 1];

    // Merge consecutive same-role user messages
    if (fixed.length > 0 && fixed[fixed.length - 1].role === msg.role && msg.role === 'user') {
      const prev = fixed[fixed.length - 1];
      for (const block of msg.content) {
        if (block.type === 'tool_result') {
          prev.content.push(block);
        } else if (block.type === 'text' && block.text) {
          const existing = prev.content.find(c => c.type === 'text');
          if (existing) existing.text += '\n' + block.text;
          else prev.content.push({ ...block });
        }
      }
      fixCount++;
      fixLog.push(`Merged consecutive user message at position ${i}`);
      continue;
    }

    fixed.push({ ...msg, content: [...msg.content] });

    // Graft missing tool_results from sibling branches
    if (msg.role === 'assistant' && msg.toolUseIds.size > 0 && next && next.role === 'user') {
      const nextResultIds = new Set(
        next.content.filter(c => c.type === 'tool_result').map(c => c.tool_use_id)
      );

      for (const tuId of msg.toolUseIds) {
        if (!nextResultIds.has(tuId)) {
          const resultMsg = toolResultByToolId.get(tuId);
          if (resultMsg) {
            const resultBlock = resultMsg.message.content.find(
              c => c.type === 'tool_result' && c.tool_use_id === tuId
            );
            if (resultBlock) {
              next.content.unshift({ ...resultBlock });
              nextResultIds.add(tuId);
              fixCount++;
              fixLog.push(`Grafted tool_result for ${tuId.slice(-8)} from sibling branch`);
              continue;
            }
          }
          // No branch result found — synthetic
          next.content.unshift({
            type: 'tool_result',
            tool_use_id: tuId,
            content: '[Tool execution interrupted]',
            is_error: true,
          });
          fixCount++;
          fixLog.push(`Synthetic tool_result for ${tuId.slice(-8)} (no sibling found)`);
        }
      }
    }

    // tool_use with no following user message at all
    if (msg.role === 'assistant' && msg.toolUseIds.size > 0 && (!next || next.role !== 'user')) {
      const syntheticContent = [];
      for (const tuId of msg.toolUseIds) {
        const resultMsg = toolResultByToolId.get(tuId);
        if (resultMsg) {
          const block = resultMsg.message.content.find(c => c.type === 'tool_result' && c.tool_use_id === tuId);
          if (block) { syntheticContent.push({ ...block }); fixCount++; continue; }
        }
        syntheticContent.push({
          type: 'tool_result',
          tool_use_id: tuId,
          content: '[Tool execution interrupted]',
          is_error: true,
        });
        fixCount++;
      }
      fixed.push({ role: 'user', content: syntheticContent, _synthetic: true });
      fixLog.push(`Inserted synthetic user message with ${syntheticContent.length} tool_result(s)`);
    }
  }

  return { fixed, fixCount, fixLog, boundaryIdx, chain };
}

// ── Write Clone ──────────────────────────────────────────────────────────────

function writeClone(sourceFile, projectDir, messages, fixResult, sourceId) {
  const cloneId = randomUUID();
  const cloneFile = join(projectDir, `${cloneId}.jsonl`);
  const { fixed, boundaryIdx, chain } = fixResult;

  const outputLines = [];

  // Copy everything up to the last compact boundary
  const lastBoundaryLine = chain[boundaryIdx]._lineNum;
  const sourceLines = readFileSync(sourceFile, 'utf-8').split('\n').filter(l => l.trim());

  for (let i = 0; i < lastBoundaryLine; i++) {
    try {
      const obj = JSON.parse(sourceLines[i]);
      if (obj.sessionId) obj.sessionId = cloneId;
      outputLines.push(JSON.stringify(obj));
    } catch {
      outputLines.push(sourceLines[i].replaceAll(sourceId, cloneId));
    }
  }

  // Find and write the compaction summary
  const postBoundary = chain.slice(boundaryIdx + 1);
  const summaryMsg = postBoundary.find(m =>
    m.message?.role === 'user' &&
    (m.message?.content?.toString().includes('This session is being continued') || m.isCompactSummary)
  );

  if (summaryMsg) {
    try {
      const obj = JSON.parse(summaryMsg._raw);
      obj.sessionId = cloneId;
      outputLines.push(JSON.stringify(obj));
    } catch {}
  }

  // Write fixed messages with clean linear parent chain
  let prevUuid = summaryMsg?.uuid || chain[boundaryIdx].uuid;
  const templateMsg = postBoundary.find(m => m.sessionId) || {};

  for (const msg of fixed) {
    if (msg._origMsg?.uuid === summaryMsg?.uuid) {
      prevUuid = msg._origMsg.uuid;
      continue;
    }

    const newUuid = msg._origMsg?.uuid || randomUUID();
    const obj = {
      parentUuid: prevUuid,
      isSidechain: false,
      userType: 'external',
      cwd: templateMsg.cwd || homedir(),
      sessionId: cloneId,
      version: templateMsg.version || '2.1.63',
      gitBranch: templateMsg.gitBranch || 'main',
      slug: templateMsg.slug || 'fixed-conversation',
      type: msg.role === 'assistant' ? 'assistant' : 'user',
      message: {
        role: msg.role,
        content: msg.content,
        ...(msg.msgId ? { id: msg.msgId, type: 'message' } : {}),
      },
      uuid: newUuid,
      timestamp: msg._origMsg?.timestamp || new Date().toISOString(),
    };

    outputLines.push(JSON.stringify(obj));
    prevUuid = newUuid;
  }

  writeFileSync(cloneFile, outputLines.join('\n') + '\n', 'utf-8');

  // Copy subagents and tool-results
  for (const subdir of ['subagents', 'tool-results']) {
    const src = join(projectDir, sourceId, subdir);
    const dst = join(projectDir, cloneId, subdir);
    if (existsSync(src)) {
      mkdirSync(dst, { recursive: true });
      cpSync(src, dst, { recursive: true });
    }
  }

  return { cloneId, cloneFile, lineCount: outputLines.length };
}

// ── Scan for broken conversations ────────────────────────────────────────────

function findConversationFiles() {
  const results = [];
  if (!existsSync(PROJECTS_DIR)) return results;

  for (const projDir of readdirSync(PROJECTS_DIR)) {
    const projPath = join(PROJECTS_DIR, projDir);
    let stat;
    try { stat = statSync(projPath); } catch { continue; }
    if (!stat.isDirectory()) continue;

    for (const file of readdirSync(projPath)) {
      if (!file.endsWith('.jsonl') || file.includes('.backup')) continue;
      const sessionId = file.replace('.jsonl', '');
      // UUID format check
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(sessionId)) continue;
      results.push({
        sessionId,
        filePath: join(projPath, file),
        projectDir: projPath,
        projectName: projDir,
      });
    }
  }
  return results;
}

function quickScanForError(filePath) {
  // Read last 50KB to check for the error pattern
  const stat = statSync(filePath);
  const readSize = Math.min(stat.size, 50000);
  const fd = readFileSync(filePath, { encoding: 'utf-8' });
  const tail = fd.slice(-readSize);
  return tail.includes('tool use concurrency issues') || tail.includes('tool_use concurrency');
}

// ── CLI ──────────────────────────────────────────────────────────────────────

function printUsage() {
  log('');
  log(colors.bold('  claude-fix-conversation') + ' — Fix the "400 tool use concurrency" error');
  log('');
  log('  ' + colors.cyan('Usage:'));
  log('    npx claude-fix-conversation                  Auto-detect & fix broken conversation');
  log('    npx claude-fix-conversation <session-id>     Fix specific conversation');
  log('    npx claude-fix-conversation --list           List broken conversations');
  log('    npx claude-fix-conversation --dry-run <id>   Analyze without fixing');
  log('');
  log('  ' + colors.cyan('What it does:'));
  log('    Creates a fixed clone of your broken conversation. The original is never modified.');
  log('    Resume the fixed clone with: claude --resume <new-session-id>');
  log('');
  log('  ' + colors.cyan('Root cause:'));
  log('    Claude Code runs tools concurrently, creating tree branches in the conversation.');
  log('    When linearized for the API, tool results on sibling branches get lost. This tool');
  log('    grafts them back from the sibling branches and rebuilds a clean message chain.');
  log('');
}

function main() {
  const args = process.argv.slice(2);

  if (args.includes('--help') || args.includes('-h')) {
    printUsage();
    process.exit(0);
  }

  const dryRun = args.includes('--dry-run');
  const listMode = args.includes('--list');
  const sessionId = args.find(a => !a.startsWith('-'));

  log('');
  log(colors.bold('  claude-fix-conversation v1.0.0'));
  log(colors.dim('  Fix "API Error: 400 due to tool use concurrency issues"'));
  log('');

  if (listMode) {
    // Scan all conversations
    log('  Scanning conversations...');
    const files = findConversationFiles();
    log(`  Found ${files.length} conversation files`);
    log('');

    let brokenCount = 0;
    for (const f of files) {
      try {
        if (quickScanForError(f.filePath)) {
          brokenCount++;
          const stat = statSync(f.filePath);
          const sizeMB = (stat.size / 1024 / 1024).toFixed(1);
          const modified = stat.mtime.toISOString().slice(0, 10);
          log(`  ${colors.red('BROKEN')} ${f.sessionId}`);
          log(`         ${colors.dim(sizeMB + 'MB | modified ' + modified + ' | ' + f.projectName)}`);
          log('');
        }
      } catch {}
    }

    if (brokenCount === 0) {
      logOk('No broken conversations found!');
    } else {
      log(`  Found ${colors.red(brokenCount + ' broken')} conversation(s).`);
      log(`  Fix with: ${colors.cyan('npx claude-fix-conversation <session-id>')}`);
    }
    log('');
    process.exit(0);
  }

  // Find the conversation to fix
  let targetFile = null;
  let targetId = null;
  let targetProjectDir = null;

  if (sessionId) {
    // Find by session ID
    const files = findConversationFiles();
    const match = files.find(f => f.sessionId === sessionId);
    if (!match) {
      logErr(`Conversation not found: ${sessionId}`);
      log('');
      log(`  Run ${colors.cyan('npx claude-fix-conversation --list')} to see broken conversations.`);
      log('');
      process.exit(1);
    }
    targetFile = match.filePath;
    targetId = match.sessionId;
    targetProjectDir = match.projectDir;
  } else {
    // Auto-detect: find the most recently broken conversation
    log('  Auto-detecting broken conversations...');
    const files = findConversationFiles();
    let newest = null;
    let newestMtime = 0;

    for (const f of files) {
      try {
        const stat = statSync(f.filePath);
        if (stat.mtimeMs > newestMtime && quickScanForError(f.filePath)) {
          newest = f;
          newestMtime = stat.mtimeMs;
        }
      } catch {}
    }

    if (!newest) {
      logOk('No broken conversations found!');
      log('');
      process.exit(0);
    }

    targetFile = newest.filePath;
    targetId = newest.sessionId;
    targetProjectDir = newest.projectDir;
    log(`  Found: ${colors.yellow(targetId)}`);
  }

  // Parse and diagnose
  log('  Parsing conversation...');
  const messages = parseJSONL(targetFile);
  log(`  ${messages.length} lines parsed`);

  log('  Diagnosing...');
  const diagnosis = diagnose(messages);

  if (!diagnosis.broken) {
    logOk('Conversation looks healthy! No violations found.');
    log('');
    log('  If you\'re still getting errors, the issue might be in a region of the');
    log('  conversation that this tool doesn\'t cover yet. Please report it at:');
    log(`  ${colors.cyan('https://github.com/akzarma/claude-fixes/issues')}`);
    log('');
    process.exit(0);
  }

  const missingResults = diagnosis.violations.filter(v => v.type === 'missing_result');
  const consecutiveRoles = diagnosis.violations.filter(v => v.type === 'consecutive_role');
  const graftable = missingResults.filter(v => v.hasBranchResult);
  const synthetic = missingResults.filter(v => !v.hasBranchResult);

  log('');
  log(`  ${colors.red('Found ' + diagnosis.violations.length + ' violations:')}`);
  if (missingResults.length) log(`    ${missingResults.length} missing tool_result(s) (${graftable.length} graftable, ${synthetic.length} synthetic)`);
  if (consecutiveRoles.length) log(`    ${consecutiveRoles.length} consecutive same-role message(s)`);
  log(`  Chain: ${diagnosis.chainLength} messages, ${diagnosis.mergedLength} after merge`);
  log('');

  if (dryRun) {
    log(colors.yellow('  DRY RUN — no changes made.'));
    log('');
    for (const v of diagnosis.violations) {
      log(`  ${v.detail}`);
    }
    log('');
    log(`  To fix, run: ${colors.cyan('npx claude-fix-conversation ' + targetId)}`);
    log('');
    process.exit(0);
  }

  // Apply fix
  log('  Fixing...');
  const fixResult = fix(messages, diagnosis);

  for (const entry of fixResult.fixLog) {
    logFix(entry);
  }

  // Verify — fixed array is already merged, just check it directly
  const postFixCheck = fixResult.fixed.map(m => ({
    ...m,
    toolUseIds: new Set(
      (m.content || []).filter(c => c.type === 'tool_use').map(c => c.id)
    ),
  }));
  const remaining = findViolations(postFixCheck, diagnosis.toolResultByToolId);

  if (remaining.length > 0) {
    logErr(`${remaining.length} violations remain after fix. This conversation may need manual repair.`);
    log('');
    process.exit(1);
  }

  logOk(`All ${diagnosis.violations.length} violations fixed (0 remaining)`);

  // Write clone
  log('');
  log('  Writing fixed clone...');
  const { cloneId, lineCount } = writeClone(targetFile, targetProjectDir, messages, fixResult, targetId);
  logOk(`Clone written: ${lineCount} lines`);

  // Summary
  log('');
  log(colors.bold('  ════════════════════════════════════════════════════════'));
  log(colors.bold(colors.green('  FIXED!')));
  log('');
  log(`  Resume your conversation with:`);
  log('');
  log(`    ${colors.cyan('claude --resume ' + cloneId)}`);
  log('');
  log(colors.dim(`  Original conversation is untouched: ${targetId}`));
  log(colors.bold('  ════════════════════════════════════════════════════════'));
  log('');
}

main();

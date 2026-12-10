// Verification for terminalResumeAgentsOnRestore on the window-owned path; fork-only branch, not part of the PR.
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test, expect } from '@stablyai/playwright-test'
import type { ElectronApplication, Page, TestInfo } from '@stablyai/playwright-test'
import { mutateStoppedProfileState } from '../../desktop/electron-fixtures/persisted-profile-state'
import { waitForActiveTerminalManager, waitForPaneCount } from '../layout/terminal-pane-operations'
import {
  ensureTerminalVisible,
  waitForActiveWorktree,
  waitForSessionReady
} from '../../desktop/renderer-probes/store'
import {
  attachRepoAndOpenTerminal,
  createRestartSession
} from '../../desktop/electron-fixtures/orca-restart'
import {
  activateWorkspaceByClick,
  sleepWorkspaceViaSidebar
} from '../../workspaces/sleep/slept-workspace-probe'
import { createSeededTestRepo } from '../../workspaces/repository-fixtures/seeded-test-repo'
import { PROTOCOL_VERSION } from '../../../../src/main/daemon/protocol/daemon-protocol-version'

const SETTLE_MS = 45_000

function readDaemonPid(userDataDir: string): number {
  const raw = readFileSync(
    path.join(userDataDir, 'daemon', `daemon-v${PROTOCOL_VERSION}.pid`),
    'utf8'
  )
  const parsed: unknown = JSON.parse(raw)
  const pid = parsed && typeof parsed === 'object' && 'pid' in parsed ? parsed.pid : undefined
  if (typeof pid !== 'number') {
    throw new Error(`Daemon pid file did not contain a numeric pid: ${raw}`)
  }
  return pid
}

function writeFakeAgent(dir: string): { command: string; log: string } {
  const command = path.join(dir, 'fake-agent.sh')
  const log = path.join(dir, 'fake-agent-resumes.log')
  writeFileSync(log, '')
  writeFileSync(
    command,
    `#!/bin/sh\nprintf '%s\\n' "$ORCA_PANE_KEY" >> '${log}'\necho "FAKE AGENT RESUMED $*"\nexec sleep 3600\n`
  )
  chmodSync(command, 0o755)
  return { command, log }
}

function resumedPaneKeys(log: string): string[] {
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
}

async function firstPaneKey(
  page: Page,
  worktreeId: string
): Promise<{ tabId: string; paneKey: string }> {
  return page.evaluate((wtId) => {
    const state = window.__store!.getState()
    const tabId = state.tabsByWorktree[wtId]![0]!.id
    const root = state.terminalLayoutsByTabId[tabId]!.root!
    let node = root
    while (node.type !== 'leaf') {
      node = node.first
    }
    return { tabId, paneKey: `${tabId}:${node.leafId}` }
  }, worktreeId)
}

async function reportWorkingAgent(
  page: Page,
  worktreeId: string,
  paneKey: string,
  sessionId: string
): Promise<void> {
  await page.evaluate(
    ({ key, wtId, id }) => {
      window
        .__store!.getState()
        .setAgentStatus(
          key,
          { state: 'working', prompt: 'finish the task', agentType: 'codex' },
          'Codex',
          undefined,
          { worktreeId: wtId },
          { providerSession: { key: 'session_id', id } }
        )
    },
    { key: paneKey, wtId: worktreeId, id: sessionId }
  )
}

async function shot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  await page.screenshot({ path: testInfo.outputPath(`${name}.png`) })
}

async function shotSettingsToggle(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  await page.evaluate(() => {
    const state = window.__store!.getState()
    state.openSettingsTarget({ pane: 'terminal', repoId: null })
    state.openSettingsPage()
  })
  const search = page.getByPlaceholder('Search settings')
  await expect(search).toBeVisible({ timeout: 10_000 })
  await search.fill('Resume agents')
  await page.getByText('Resume agents when terminals restore').first().click()
  const row = page.getByText('Resume agents when terminals restore').last()
  await row.scrollIntoViewIfNeeded()
  await expect(row).toBeInViewport({ timeout: 10_000 })
  await shot(page, testInfo, name)
}

function repoPathOrSkip(): string {
  return createSeededTestRepo({ publishPath: false })
}

async function relaunchAfterReboot(
  testInfo: Parameters<Parameters<typeof test>[2]>[1],
  resumeAgentsOnRestore: boolean | undefined,
  run: (page: Page, paneKey: string, tabId: string, log: string) => Promise<void>
): Promise<void> {
  const repoPath = repoPathOrSkip()
  const fakeAgent = writeFakeAgent(testInfo.outputPath())
  const session = createRestartSession(testInfo)
  let firstApp: ElectronApplication | null = null
  let secondApp: ElectronApplication | null = null
  try {
    const firstLaunch = await session.launch()
    firstApp = firstLaunch.app
    const page = await firstApp.firstWindow()
    const worktreeId = await attachRepoAndOpenTerminal(page, repoPath)
    await waitForSessionReady(page)
    await waitForActiveWorktree(page)
    await ensureTerminalVisible(page)
    await waitForActiveTerminalManager(page, 30_000)
    await waitForPaneCount(page, 1, 30_000)
    await page.evaluate(
      ({ value, command }) =>
        window.__store!.getState().updateSettings({
          ...(value === undefined ? {} : { terminalResumeAgentsOnRestore: value }),
          agentCmdOverrides: { codex: command },
          agentDefaultArgs: { codex: '' }
        }),
      { value: resumeAgentsOnRestore, command: fakeAgent.command }
    )
    const { tabId, paneKey } = await firstPaneKey(page, worktreeId)
    const sessionId = `e2e-resume-on-restore-${Date.now()}`
    session.seedCodexResumeRollout(sessionId, repoPath)
    await reportWorkingAgent(page, worktreeId, paneKey, sessionId)

    const daemonPid = readDaemonPid(session.userDataDir)
    await session.close(firstApp)
    firstApp = null
    mutateStoppedProfileState(session.userDataDir, (state) => {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: local fixture.
      const data = state as {
        workspaceSession?: {
          sleepingAgentSessionsByPaneKey?: Record<string, { launchConfig?: unknown }>
        }
      }
      for (const record of Object.values(
        data.workspaceSession?.sleepingAgentSessionsByPaneKey ?? {}
      )) {
        record.launchConfig = { agentCommand: fakeAgent.command, agentArgs: '', agentEnv: {} }
      }
    })
    process.kill(daemonPid, 'SIGKILL')

    const secondLaunch = await session.launch()
    secondApp = secondLaunch.app
    await waitForSessionReady(secondLaunch.page)
    await expect
      .poll(() => secondLaunch.page.evaluate(() => window.__store?.getState().activeWorktreeId), {
        timeout: 15_000
      })
      .toBe(worktreeId)
    await ensureTerminalVisible(secondLaunch.page)
    await run(secondLaunch.page, paneKey, tabId, fakeAgent.log)
  } finally {
    if (secondApp) {
      await session.close(secondApp)
    }
    if (firstApp) {
      await session.close(firstApp)
    }
    await session.dispose()
  }
}

test('setting absent (default on): a restored pane resumes its agent', async (// oxlint-disable-next-line no-empty-pattern -- Playwright fixture opt-out.
{}, testInfo) => {
  test.skip(process.platform === 'win32', 'POSIX fake agent')
  await relaunchAfterReboot(testInfo, undefined, async (page, paneKey, _tabId, log) => {
    await expect.poll(() => resumedPaneKeys(log), { timeout: 90_000 }).toEqual([paneKey])
    await page.waitForTimeout(2_000)
    await shot(page, testInfo, 'on-restored-pane')
  })
})

test('setting off: a restored pane opens a plain shell and keeps its record', async (// oxlint-disable-next-line no-empty-pattern -- Playwright fixture opt-out.
{}, testInfo) => {
  test.skip(process.platform === 'win32', 'POSIX fake agent')
  await relaunchAfterReboot(testInfo, false, async (page, paneKey, tabId, log) => {
    await expect
      .poll(
        () =>
          page.evaluate((id) => window.__store!.getState().ptyIdsByTabId[id]?.length ?? 0, tabId),
        { timeout: 30_000, message: 'the restored pane never started a shell' }
      )
      .toBeGreaterThan(0)
    await page.waitForTimeout(SETTLE_MS)
    expect(resumedPaneKeys(log), 'the agent resumed with the setting off').toEqual([])
    const kept = await page.evaluate(
      (key) => window.__store!.getState().sleepingAgentSessionsByPaneKey[key]?.origin ?? null,
      paneKey
    )
    expect(kept, 'the resume record was dropped').not.toBeNull()
    await shot(page, testInfo, 'off-restored-pane')
    await shotSettingsToggle(page, testInfo, 'off-settings-toggle')
  })
})

test('setting off: a slept workspace still wakes its agent', async (// oxlint-disable-next-line no-empty-pattern -- Playwright fixture opt-out.
{}, testInfo) => {
  test.skip(process.platform === 'win32', 'POSIX fake agent')
  const repoPath = repoPathOrSkip()
  const fakeAgent = writeFakeAgent(testInfo.outputPath())
  const session = createRestartSession(testInfo)
  let app: ElectronApplication | null = null
  try {
    const launch = await session.launch()
    app = launch.app
    const page = await app.firstWindow()
    await waitForSessionReady(page)
    const worktreeId = await attachRepoAndOpenTerminal(page, repoPath)
    await page.evaluate(
      (command) =>
        window.__store!.getState().updateSettings({
          terminalResumeAgentsOnRestore: false,
          agentCmdOverrides: { codex: command },
          agentDefaultArgs: { codex: '' }
        }),
      fakeAgent.command
    )
    await ensureTerminalVisible(page)
    await waitForActiveTerminalManager(page, 30_000)
    await waitForPaneCount(page, 1, 30_000)
    const { paneKey } = await firstPaneKey(page, worktreeId)
    const sessionId = `e2e-slept-wake-${Date.now()}`
    session.seedCodexResumeRollout(sessionId, repoPath)
    await reportWorkingAgent(page, worktreeId, paneKey, sessionId)
    await sleepWorkspaceViaSidebar(page, worktreeId)
    await expect
      .poll(
        () =>
          page.evaluate(
            (key) => window.__store!.getState().sleepingAgentSessionsByPaneKey[key]?.origin ?? null,
            paneKey
          ),
        { timeout: 30_000 }
      )
      .toBe('worktree-sleep')
    await activateWorkspaceByClick(page, worktreeId)
    await ensureTerminalVisible(page)
    await expect.poll(() => resumedPaneKeys(fakeAgent.log), { timeout: 45_000 }).toEqual([paneKey])
  } finally {
    if (app) {
      await session.close(app)
    }
    await session.dispose()
  }
})

test('zz publish verification screenshots', () => {
  throw new Error('Deliberate failure so CI uploads test-results/ with the screenshots')
})

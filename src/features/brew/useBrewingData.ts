import { useEffect, useRef, useState } from 'react'
import { withDisplayedScaleWeight, withHomeMachineDisplay, withHomeTankDisplay, withScaleConnection, withUnknownSteamState } from './homeDisplayUpdates'
import { cloneJsonData, createId } from '../../utils/browserCompatibility'
import { t } from '../../i18n/index.ts'
import { playCompletionSound } from '../../audio/completionSound'
import { deleteProfile, updateSettings } from '../../api/decaid/client'
import { librarySaveMetadata } from '../profiles/profileLibraryModel'
import { assertProfileDeletionAllowed, canDeleteProfile, deleteVerifiedUserProfile, favoritesWithoutProfile } from '../profiles/profileDeletion'
import { hotWaterWeightStoppingPatch } from '../settings/yieldLookAhead'
import { hotWaterSettings } from './hotWaterSettings'
import type { HotWaterShotSettings } from './hotWaterSync'
import { hotWaterTargetTemperature } from './hotWaterSync'
import { activeProfileForWorkflow, applyWorkflow, carouselProfiles, favoriteProfileSlots as resolveFavoriteProfileSlots, isCleaningProfile, profileRecordsToDomain, profilesWithParsedTitles, retainedAdHocProfileAtBrewStart, shotStage, shotToDomain as rawShotToDomain, STEAM_HEATER_READY_C, tankMillilitres } from '../../api/decaid/adapters'
import { getDecaidEndpoints } from '../../api/decaid/config'
import { reconcileStageReasons, type StageAdvanceEvidence } from './stageMoveOn'
import { readStageEvidence, saveStageEvidence, withStageEvidence } from './stageEvidenceStorage'
import { recordedStopReason, weightAdvanceEvidence } from './stageShotEvents'
import type { DecaidProfileStep, ShotRecord, ShotStateEvent } from '../../api/decaid/types'
import { connectDevice, createProfile, DecaidApiError, getDecentAccountStatus, getDevices, getFavoriteAssignments, getLatestShot, getMachineSettings, getProfile, getProfiles, getSettings, getSharedSetting, getShot, getShotHistory, getWorkflow, scanForDevices, setMachineProfile, setMachineState, setSharedSetting, tareScale, updateProfile, updateProfileMetadata, updateWorkflow } from '../../api/decaid/client'
import { displayBrightness } from '../settings/displayBrightness'
import { workflowPatchForSavedActiveProfile, workflowValuesForProfile } from '../../api/decaid/profileWorkflow'
import { createMachineReadinessTracker } from '../../api/decaid/readiness'
import { subscribe } from '../../api/decaid/socket'
import type { DecaidProfile, DecaidProfileRecord, DecaidWorkflowPatch, FavoriteAssignments, MachineSnapshot, ScaleSnapshot, TimeToReadyFrame, WaterLevels } from '../../api/decaid/types'
import { liveScaleDisplayWeight, liveShotYield, normalizedLiveScaleWeight, scaleConnectionIsActive, WATER_TANK_SENSOR_FULL_MM, waterTankLevelState } from '../../domain/brewing'
import type { AvailableScale, BrewProfile, BrewingScreenModel, DataConnection, EditableMachineSetting, EditableProfileSetting, LiveBrewState, LiveShotPoint, LiveUtilityOperation, MachineReadiness, PreviousShot, PreviousShotStatus, ScaleConnection, SettingFeedback, UtilityMetricId, UtilityOperationKind } from '../../domain/brewing'
import { brewingFixture, demoLiveBrewFixture } from '../../fixtures/brewingFixture'
import { scaleFixtureForKey } from '../../fixtures/scaleFixtures'
import { cleaningRestorePatch, isCleaningSequenceRun, prepareCleaningProfileForEspressoStart, profileForCleaningShortcut } from '../cleaning/cleaningSequence'
import { observePostShotWeight, reconciledShotPoints, reconciledShotYield, withSettledLiveYield, type YieldFinalizationState } from '../history/shotYieldFinalization'
import { LAST_SELECTED_PROFILE_LOCAL_KEY, LAST_SELECTED_PROFILE_SHARED_KEY, normalizeRememberedProfileId, resolveRememberedProfileId } from '../profiles/profileSelectionPersistence'
import { profileAuthorForAccount } from '../profiles/profileAuthor'
import { assertMatchingProfileReadback, assertVerifiedProfileRecord, ProfileSaveVerificationError } from '../profiles/profileSaveVerification'
import { rinseWorkflowPatchFromMachineSettings } from './flushSettings'
import { isSuccessfulEspressoCompletion, shouldPlayCompletionCue } from './completionCue'
import { DEMO_BREW_TICK_MS, demoBrewForProfile, demoBrewPointsAtElapsed, demoPullIsEnabled, isConnectedMockDe1, type DemoBrewDefinition } from './demoBrew'
import { advanceShotTimeline, appendLiveShotSample, beginSkipTransition, isEspressoMonitoringSnapshot, observeSkipTransition, shouldAutoTareAtShotStart, type SkipTransition } from './liveShotState'
import { createStopObservation, requestMachineStop } from './stopRequest'
import { createBackgroundScaleSearch } from './backgroundScaleSearch'
import { remainingScaleChoices, scalePickerChoices, type ScaleScan } from './scaleDiscovery'
import { observeTareShotState, requestGuardedScaleTare, scaleTareBlocked, type ScaleTareState } from './scaleTareSafety'
import { sleepMachineWithConfiguredScalePolicy } from './sleepControl'
import { createUtilityDismissal, utilityElapsedMs, utilityTimerStartedAt } from './utilityOperationTiming'
import { readBestpressoPreferences, useBestpressoPreferences } from '../settings/bestpressoPreferences'
import { UNIFIED_SETTINGS_SAVED_EVENT, type UnifiedSettingsSnapshot } from '../settings/useUnifiedSettings'

const currentWaterThresholds = () => {
  const preferences = readBestpressoPreferences()
  return { warningLevelMl: preferences.waterWarningLevelMl, criticalLevelMl: preferences.waterCriticalLevelMl }
}

const shotToDomain = (shot: ShotRecord) => reconcileStageReasons(withStageEvidence(rawShotToDomain(shot), readStageEvidence(getDecaidEndpoints().apiBase, shot.id)))
const MINIMUM_SCALE_SCAN_MS = 10_000
const fixtureProfiles = profilesWithParsedTitles(brewingFixture.profiles)
const localScaleFixture = import.meta.env.DEV
  ? scaleFixtureForKey(new URLSearchParams(window.location.search).get('mockScale'))
  : undefined
const localLiveBrewFixture = import.meta.env.DEV && new URLSearchParams(window.location.search).get('demoShot') === 'live'
  ? { ...demoLiveBrewFixture, points: [...demoLiveBrewFixture.points] }
  : undefined

interface LiveShotSession {
  profileNameFallback?: PreviousShot['profileNameFallback']
  shotId?: string
  profileSteps?: DecaidProfileStep[]
  stageEvidence: StageAdvanceEvidence[]
  stopReason?: string
  kind: 'espresso' | 'cleaning'
  beverageType?: string
  startedAt: number
  telemetryStartedAt?: number
  lastSampleReceivedAt?: number
  profileName: string
  targetYield?: number
  stepNames?: string[]
  points: LiveShotPoint[]
}

interface DemoBrewSession extends DemoBrewDefinition {
  profileNameFallback?: PreviousShot['profileNameFallback']
  startedAt: number
  interval: number | null
}

interface PendingCleaningSequence {
  profileId: string
  profileName: string
  stepNames?: string[]
}

interface PendingYieldFinalization {
  session: LiveShotSession
  localShotId: string
  state: YieldFinalizationState
  displayWeight: number
  timeout: number | null
}

interface UtilityOperationSession {
  kind: UtilityOperationKind
  startedAt?: number
  lastAt: number
  previousFlow: number
  volumeMl: number
  weightGrams?: number
}

const snapshotTime = (timestamp?: string) => {
  const parsed = timestamp ? Date.parse(timestamp) : Number.NaN
  return Number.isFinite(parsed) ? parsed : Date.now()
}

const operationKindForSnapshot = (snapshot: MachineSnapshot): UtilityOperationKind | null => {
  const state = (typeof snapshot.state === 'string' ? snapshot.state : snapshot.state?.state)?.toLowerCase()
  if (state === 'hotwater') return 'hotWater'
  if (state === 'steam') return 'steam'
  if (state === 'flush') return 'flush'
  return null
}

const machineStateForSnapshot = (snapshot: MachineSnapshot) => (typeof snapshot.state === 'string' ? snapshot.state : snapshot.state?.state)?.toLowerCase()

const metricNumber = (model: BrewingScreenModel, utilityId: 'water' | 'steam', metricId: UtilityMetricId) => {
  const value = Number(model.utilities.find((utility) => utility.id === utilityId)?.metrics.find((metric) => metric.id === metricId)?.value)
  return Number.isFinite(value) ? value : undefined
}

// Live machine readback wins over an older workflow poll. The workflow is a
// saved recipe, not proof that the physical device currently holds its values.
const withHotWaterReadback = (model: BrewingScreenModel): BrewingScreenModel => {
  const water = hotWaterSettings.readback()
  return { ...model, utilities: model.utilities.map((utility) => utility.id !== 'water' ? utility : {
    ...utility,
    metrics: utility.metrics.map((metric) => {
      const value = metric.id === 'volume' ? water.volume : metric.id === 'temperature' ? water.targetTemperature : metric.id === 'maxDuration' ? water.duration : undefined
      return value === undefined ? metric : { ...metric, value: String(value) }
    }),
  }) }
}

const localFavoriteStorageKey = 'bestpresso.favorite-profile-ids.v1'

const favoriteAssignmentsForSlots = (slots: Array<string | null>): FavoriteAssignments => Object.fromEntries(Array.from({ length: 5 }, (_, slot) => [String(slot), slots[slot] ?? null]))

const storedFixtureFavoriteAssignments = () => {
  try {
    const raw = window.localStorage.getItem(localFavoriteStorageKey)
    if (raw === null) return null
    const stored = JSON.parse(raw)
    return Array.isArray(stored) ? favoriteAssignmentsForSlots(Array.from({ length: 5 }, (_, slot) => typeof stored[slot] === 'string' ? stored[slot] : null)) : null
  } catch {
    return null
  }
}

const storedLastSelectedProfileId = () => {
  try { return normalizeRememberedProfileId(window.localStorage.getItem(LAST_SELECTED_PROFILE_LOCAL_KEY)) }
  catch { return null }
}

const storeLastSelectedProfileIdLocally = (profileId: string) => {
  try { window.localStorage.setItem(LAST_SELECTED_PROFILE_LOCAL_KEY, profileId) }
  catch { /* Decaid's shared store remains the durable source. */ }
}

export function useBrewingData() {
  const { preferences } = useBestpressoPreferences()
  const [model, setModel] = useState<BrewingScreenModel>(() => withUnknownSteamState({ ...brewingFixture, profiles: fixtureProfiles.slice(0, 5), previousShot: null }))
  const [allProfiles, setAllProfiles] = useState(fixtureProfiles)
  const [favoriteProfileSlots, setFavoriteProfileSlots] = useState<Array<string | null>>(fixtureProfiles.slice(0, 5).map((profile) => profile.id))
  const [heatingSeconds, setHeatingSeconds] = useState<number | null>(null)
  const [connection, setConnection] = useState<DataConnection>('connecting')
  const [machineConnection, setMachineConnection] = useState<DataConnection>('connecting')
  const [mockDe1Connected, setMockDe1Connected] = useState(false)
  const [scale, setScale] = useState<ScaleConnection>(localScaleFixture ?? { status: 'disconnected' })
  const [availableScales, setAvailableScales] = useState<AvailableScale[]>([])
  const [scaleConnectPendingId, setScaleConnectPendingId] = useState<string | null>(null)
  const [scaleTarePending, setScaleTarePending] = useState(false)
  const [scaleTareDisabled, setScaleTareDisabled] = useState(true)
  const tareSafety = useRef<ScaleTareState>({ shotActive: false, machineKnown: false, scaleConnected: false, preparing: false })
  const rememberTarePolicy = (blockDuringShot: boolean | undefined) => {
    tareSafety.current.blockDuringShot = blockDuringShot
    setScaleTareDisabled(scaleTareBlocked(tareSafety.current))
  }
  const [brewStopPending, setBrewStopPending] = useState(false)
  const [brewSkipPending, setBrewSkipPending] = useState(false)
  const [cleaningStartPending, setCleaningStartPending] = useState(false)
  const [cleaningPreparedProfileId, setCleaningPreparedProfileId] = useState<string | null>(null)
  const [sleepPending, setSleepPending] = useState(false)
  const [sleepScreenActive, setSleepScreenActive] = useState(false)
  const [machineActionError, setMachineActionError] = useState<string | null>(null)
  useEffect(() => {
    if (connection !== 'connected' || scale.status !== 'connected') return
    let cancelled = false
    const enableWeightStopping = async () => {
      try {
        const current = await getSettings()
        const patch = hotWaterWeightStoppingPatch(current)
        if (!cancelled && Object.keys(patch).length) {
          await updateSettings(patch)
        }
      } catch {
        if (!cancelled) setMachineActionError(t('brew.data.error.weightStoppingFailed'))
      }
    }
    void enableWeightStopping()
    return () => { cancelled = true }
  }, [connection, scale.status, scale.id])
  const [settingFeedback, setSettingFeedback] = useState<SettingFeedback | null>(null)
  const [settingFeedbackVisible, setSettingFeedbackVisible] = useState(false)
  const [previousShotStatus, setPreviousShotStatus] = useState<PreviousShotStatus>('loading')
  const [shotHistory, setShotHistory] = useState<PreviousShot[]>(() => brewingFixture.previousShot ? [{ ...brewingFixture.previousShot, id: 'fixture-latest' }] : [])
  const [liveBrew, setLiveBrew] = useState<LiveBrewState>(localLiveBrewFixture ?? { active: false, visible: false, elapsedMs: 0, points: [] })
  const [utilityOperation, setUtilityOperation] = useState<LiveUtilityOperation | null>(null)
  const sleepRequestInFlight = useRef(false)
  const wakeScreenDismissed = useRef(false)
  const previousReadiness = useRef<MachineReadiness | null>(null)
  const readinessTracker = useRef(createMachineReadinessTracker())
  const profileRecords = useRef<DecaidProfileRecord[]>([])
  const profileDeletionInFlight = useRef(false)
  const favoriteAssignments = useRef<FavoriteAssignments | null>(null)
  const feedbackTimeout = useRef<number | null>(null)
  const actionErrorTimeout = useRef<number | null>(null)
  const manualScaleSearchInFlight = useRef(false)
  const activeScaleScan = useRef<Promise<ScaleScan> | null>(null)
  const preferredScaleId = useRef<string | null>(null)
  const connectedScale = useRef(Boolean(localScaleFixture))
  const scaleStreamConnected = useRef(Boolean(localScaleFixture))
  const scaleTareInFlight = useRef(false)
  const brewStopRequestInFlight = useRef(false)
  const latestMachineTimestamp = useRef<string | undefined>(undefined)
  const pendingStopRequest = useRef<{ session: LiveShotSession; evidence: ReturnType<typeof createStopObservation<LiveShotSession>> } | null>(null)
  const brewSkipRequestInFlight = useRef(false)
  const brewSkipTransition = useRef<SkipTransition | null>(null)
  const cleaningStartInFlight = useRef(false)
  const pendingCleaningSequence = useRef<PendingCleaningSequence | null>(null)
  const cleaningRestoreWorkflow = useRef<DecaidWorkflowPatch | null>(null)
  const latestScaleSnapshot = useRef<Pick<LiveShotPoint, 'weight' | 'weightFlow'>>({})
  const latestTankVolume = useRef<number | null>(null)
  const machineNeedsWater = useRef(false)
  const machineConnectionRef = useRef<DataConnection>('connecting')
  const liveShotSession = useRef<LiveShotSession | null>(null)
  const demoBrewSession = useRef<DemoBrewSession | null>(null)
  const utilityOperationSession = useRef<UtilityOperationSession | null>(null)
  const allProfilesRef = useRef(allProfiles)
  const retainedAdHocProfileId = useRef<string | null>(null)
  const latestModel = useRef(model)
  const latestFlushDuration = useRef<number | undefined>(undefined)
  const shotHistoryCache = useRef(new Map<string, NonNullable<BrewingScreenModel['previousShot']>>())

  useEffect(() => { allProfilesRef.current = allProfiles }, [allProfiles])
  useEffect(() => { latestModel.current = model }, [model])
  useEffect(() => {
    const volume = latestTankVolume.current
    if (volume === null) return
    const tankState = waterTankLevelState(volume, machineNeedsWater.current, {
      warningLevelMl: preferences.waterWarningLevelMl,
      criticalLevelMl: preferences.waterCriticalLevelMl,
    })
    setModel((current) => ({
      ...current,
      utilities: current.utilities.map((utility) => utility.id === 'tank'
        ? { ...utility, alert: tankState === 'needsWater', warning: tankState === 'warning' }
        : utility),
    }))
  }, [preferences.waterWarningLevelMl, preferences.waterCriticalLevelMl])
  useEffect(() => () => {
    const interval = demoBrewSession.current?.interval
    if (interval != null) window.clearInterval(interval)
  }, [])

  const finishDemoBrew = (session: DemoBrewSession, elapsedMs: number, playCue: boolean) => {
    if (demoBrewSession.current !== session) return
    if (session.interval !== null) window.clearInterval(session.interval)
    session.interval = null
    demoBrewSession.current = null
    const finalElapsedMs = Math.max(0, Math.min(elapsedMs, session.durationMs))
    const points = demoBrewPointsAtElapsed(session.points, finalElapsedMs)
    const finalWeight = points.at(-1)?.weight
    const completedShot: PreviousShot = {
      id: `demo-${session.startedAt}`,
      profileName: session.profileName, profileNameFallback: session.profileNameFallback,
      timestamp: new Date(session.startedAt).toISOString(),
      totalYield: (finalWeight ?? 0).toFixed(1),
      totalTime: String(Math.max(1, Math.round(finalElapsedMs / 1000))),
      targetYield: session.targetYield,
      points,
    }
    setLiveBrew({ active: false, visible: true, startedAt: session.startedAt, kind: 'espresso', profileName: session.profileName, profileNameFallback: session.profileNameFallback, targetYield: session.targetYield, scaleWeight: finalWeight, elapsedMs: finalElapsedMs, points })
    setModel((current) => ({ ...current, previousShot: completedShot }))
    setShotHistory((current) => [completedShot, ...current.filter((shot) => shot.id !== completedShot.id)])
    setPreviousShotStatus('fixture')
    if (playCue) void playCompletionSound()
  }

  const startDemoBrew = (profileId: string) => {
    if (!demoPullIsEnabled(connection, mockDe1Connected) || demoBrewSession.current || liveBrew.active) return
    const profile = latestModel.current.profiles.find((candidate) => candidate.id === profileId)
    if (!profile || profile.id !== latestModel.current.activeProfileId) return
    const definition = demoBrewForProfile(profile)
    const startedAt = Date.now()
    const session: DemoBrewSession = { ...definition, startedAt, interval: null }
    demoBrewSession.current = session
    const render = () => {
      if (demoBrewSession.current !== session) return
      const elapsedMs = Math.min(session.durationMs, Date.now() - session.startedAt)
      const points = demoBrewPointsAtElapsed(session.points, elapsedMs)
      setLiveBrew({ active: true, visible: true, startedAt: session.startedAt, kind: 'espresso', profileName: session.profileName, profileNameFallback: session.profileNameFallback, targetYield: session.targetYield, scaleWeight: points.at(-1)?.weight, elapsedMs, points })
      if (elapsedMs >= session.durationMs) finishDemoBrew(session, elapsedMs, true)
    }
    render()
    if (demoBrewSession.current === session) session.interval = window.setInterval(render, DEMO_BREW_TICK_MS)
  }

  const runScaleScan = () => {
    if (activeScaleScan.current) return activeScaleScan.current
    const minimumDuration = new Promise<void>((resolve) => window.setTimeout(resolve, MINIMUM_SCALE_SCAN_MS))
    const request = Promise.all([scanForDevices(), minimumDuration])
      .then(async ([scanned]) => ({ scanned, devices: await getDevices() }))
    activeScaleScan.current = request
    const clearRequest = () => {
      if (activeScaleScan.current === request) activeScaleScan.current = null
    }
    request.then(clearRequest, clearRequest)
    return request
  }

  const rememberFlushDuration = (workflow: Awaited<ReturnType<typeof getWorkflow>>) => {
    const duration = workflow.rinseData?.duration
    if (typeof duration === 'number' && Number.isFinite(duration)) latestFlushDuration.current = duration
    return workflow
  }

  useEffect(() => {
    const applySavedSettings = (event: Event) => {
      const snapshot = (event as CustomEvent<UnifiedSettingsSnapshot>).detail
      if (snapshot?.rea) rememberTarePolicy(snapshot.rea.blockTareDuringShot)
      if (!snapshot?.workflow) return
      rememberFlushDuration(snapshot.workflow)
      setModel((current) => applyWorkflow(current, snapshot.workflow, profileRecords.current, favoriteAssignments.current, retainedAdHocProfileId.current))
    }
    window.addEventListener(UNIFIED_SETTINGS_SAVED_EVENT, applySavedSettings)
    return () => window.removeEventListener(UNIFIED_SETTINGS_SAVED_EVENT, applySavedSettings)
  }, [])

  const dimDisplay = async () => {
    try { await displayBrightness.dim(readBestpressoPreferences().screensaverBrightness) }
    catch { /* Sleeping the machine remains the priority. */ }
  }

  const restoreDisplay = async () => {
    try { await displayBrightness.restore() }
    catch { /* Waking the machine remains the priority. */ }
  }

  useEffect(() => {
    if (connection !== 'connected') return
    void displayBrightness.replay().catch(() => { /* Display support is optional. */ })
  }, [connection])

  const showMachineActionError = (message: string | null) => {
    if (actionErrorTimeout.current !== null) window.clearTimeout(actionErrorTimeout.current)
    actionErrorTimeout.current = null
    setMachineActionError(message)
    if (message) actionErrorTimeout.current = window.setTimeout(() => {
      setMachineActionError(null)
      actionErrorTimeout.current = null
    }, 5000)
  }

  const setDisplayedScaleWeight = (weight: number) => {
    setModel(current => withDisplayedScaleWeight(current, weight))
  }

  const requestScaleTare = async (silent = false) => {
    if (!connectedScale.current || scaleTareInFlight.current) return false
    scaleTareInFlight.current = true
    if (!silent) {
      showMachineActionError(null)
      setScaleTarePending(true)
    }
    try {
      const result = await requestGuardedScaleTare({
        automatic: silent,
        readState: () => ({ ...tareSafety.current, scaleConnected: connectedScale.current }),
        refreshSettings: async () => rememberTarePolicy((await getSettings()).blockTareDuringShot),
        sendTare: tareScale,
      })
      if (result !== 'tared') {
        if (!silent && result !== 'cancelled') showMachineActionError(t(result === 'blocked'
          ? 'brew.data.error.tareUnavailableDuringShot'
          : 'brew.data.error.tareScaleDisconnected'))
        return false
      }
      latestScaleSnapshot.current = { ...latestScaleSnapshot.current, weight: 0 }
      setDisplayedScaleWeight(0)
      return true
    } catch (error) {
      if (!silent) {
        if (error instanceof DecaidApiError && error.type === 'block_tare_during_shot') {
          showMachineActionError(t('brew.data.error.tareUnavailableDuringShot'))
        } else if (error instanceof DecaidApiError && error.status === 404) {
          showMachineActionError(t('brew.data.error.tareScaleDisconnected'))
        } else {
          showMachineActionError(t('brew.data.error.tareRejected'))
        }
      }
      return false
    } finally {
      scaleTareInFlight.current = false
      if (!silent) setScaleTarePending(false)
    }
  }

  useEffect(() => {
    let disposed = false
    const evidenceSource = getDecaidEndpoints().apiBase
    let completedSession: LiveShotSession | null = null
    let hotWaterMachineState: string | undefined
    let hotWaterWorkflow: Awaited<ReturnType<typeof getWorkflow>> = {}
    let hotWaterWorkflowLoaded = false
    let hotWaterSyncPending = false
    const reconcileHotWater = () => {
      if (disposed || hotWaterSyncPending || !hotWaterWorkflowLoaded) return
      hotWaterSyncPending = true
      void hotWaterSettings.reconcile(hotWaterWorkflow, () => !disposed && machineConnectionRef.current === 'connected' && hotWaterMachineState === 'idle' && !liveShotSession.current && !cleaningRestoreWorkflow.current)
        .then((workflow) => {
          if (disposed || !workflow) return
          hotWaterWorkflow = workflow
          setModel((current) => withHotWaterReadback(applyWorkflow(current, workflow, profileRecords.current, favoriteAssignments.current, retainedAdHocProfileId.current)))
        })
        .catch(() => {
          if (!disposed) showMachineActionError(t('brew.data.error.hotWaterSyncFailed'))
        })
        .finally(() => { hotWaterSyncPending = false })
    }
    let timeToReadyEstimate: { deadline: number; receivedAt: number } | null = null
    let latestShotRefreshTimeout: number | null = null
    let snapshotConnected = false
    const backgroundScaleSearch = createBackgroundScaleSearch({
      state: () => ({ preferredScaleId: preferredScaleId.current, scaleConnected: connectedScale.current,
        machineConnected: machineConnectionRef.current === 'connected' && snapshotConnected, readiness: previousReadiness.current,
        machineBusy: Boolean(liveShotSession.current || utilityOperationSession.current || pendingCleaningSequence.current),
      }),
      scan: async () => {
        const { devices } = await runScaleScan()
        if (!disposed && devices.some(device => device.type === 'scale' && device.state === 'connected')) connectedScale.current = true
      },
      schedule: (callback, delay) => window.setTimeout(callback, delay),
      cancel: timer => window.clearTimeout(timer),
    })
    const resumeScaleSearch = () => { if (document.visibilityState === 'visible') backgroundScaleSearch.reset() }
    document.addEventListener('visibilitychange', resumeScaleSearch)
    let pendingYieldFinalization: PendingYieldFinalization | null = null
    let pendingScaleRenderWeight: { display: number; operational: number } | null = null
    let scaleRenderFrame: number | null = null
    const settledYieldBySession = new Map<number, number>()
    const utilityDismissal = createUtilityDismissal(
      (callback, delay) => window.setTimeout(callback, delay),
      timer => window.clearTimeout(timer),
      () => { if (!disposed) setUtilityOperation(null) },
    )

    const scheduleScaleWeightRender = (displayWeight: number, operationalWeight: number) => {
      pendingScaleRenderWeight = { display: displayWeight, operational: operationalWeight }
      if (scaleRenderFrame !== null) return
      scaleRenderFrame = window.requestAnimationFrame(() => {
        scaleRenderFrame = null
        const latestWeight = pendingScaleRenderWeight
        pendingScaleRenderWeight = null
        if (latestWeight === null || disposed) return
        const operation = utilityOperationSession.current
        if (operation?.kind === 'hotWater') {
          operation.weightGrams = latestWeight.operational
          setUtilityOperation((current) => current?.kind === 'hotWater'
            ? { ...current, scaleConnected: true, weightGrams: latestWeight.operational }
            : current)
          return
        }
        if (liveShotSession.current?.kind === 'espresso') {
          setLiveBrew((current) => current.active && current.kind === 'espresso'
            ? { ...current, scaleWeight: latestWeight.operational }
            : current)
          return
        }
        setDisplayedScaleWeight(latestWeight.display)
      })
    }

    const updateMachineConnection = (next: DataConnection) => {
      const previous = machineConnectionRef.current
      if (previous === next) return
      machineConnectionRef.current = next
      setMachineConnection(next)
      if (next !== 'connected') {
        tareSafety.current.machineKnown = false
        tareSafety.current.preparing = false
        setScaleTareDisabled(scaleTareBlocked(tareSafety.current))
        pendingStopRequest.current?.evidence.disconnect()
        latestMachineTimestamp.current = undefined
        hotWaterMachineState = undefined
        hotWaterSettings.disconnect()
        previousReadiness.current = null
        readinessTracker.current.reset()
        setHeatingSeconds(null)
        if (previous === 'connected') {
          setSleepScreenActive(false)
          void restoreDisplay()
        }
      }
      backgroundScaleSearch.refresh()
    }

    const applyConnectedDevices = (devices: Awaited<ReturnType<typeof getDevices>>) => {
      const connectedMachine = devices.find((device) => device.type === 'machine' && device.state === 'connected')
      const activeScale = localScaleFixture ?? devices.find((device) => device.type === 'scale' && device.state === 'connected')
      const scaleConnected = scaleConnectionIsActive(Boolean(activeScale), scaleStreamConnected.current)
      connectedScale.current = scaleConnected
      const preferred = preferredScaleId.current
      setAvailableScales(current => scaleConnected && current.length ? [] : remainingScaleChoices(current, devices, preferred))
      setMockDe1Connected(isConnectedMockDe1(connectedMachine))
      updateMachineConnection(connectedMachine ? 'connected' : 'disconnected')
      backgroundScaleSearch.refresh()
      setScale((current) => withScaleConnection(current, current.status === 'searching'
        ? current
        : activeScale
          ? { status: 'connected', id: activeScale.id, name: activeScale.name || t('brew.data.scale.fallbackName') }
          : scaleStreamConnected.current
            ? { ...current, status: 'connected', name: current.name || t('brew.data.scale.fallbackName') }
            : { status: 'disconnected' }))
    }

    const refreshConnectedDevices = () => getDevices().then((devices) => {
      if (!disposed) applyConnectedDevices(devices)
      return devices
    })

    const schedulePersistedShotRefresh = (session: LiveShotSession, attempt = 0) => {
      if (latestShotRefreshTimeout !== null) window.clearTimeout(latestShotRefreshTimeout)
      latestShotRefreshTimeout = window.setTimeout(() => {
        getLatestShot().then((shot) => {
          if (disposed) return
          const timestamp = shot?.timestamp ? Date.parse(shot.timestamp) : Number.NaN
          const isCompletedSession = shot && (session.shotId ? shot.id === session.shotId
            : Number.isFinite(timestamp) && timestamp >= session.startedAt - 2_000 && timestamp <= (session.telemetryStartedAt ?? session.startedAt) + 2_000)
          if (isCompletedSession) {
            if (shot.id) saveStageEvidence(evidenceSource, shot.id, { events: session.stageEvidence, stopReason: session.stopReason })
            const persistedShot = shotToDomain(shot)
            const domainShot = reconcileStageReasons({
              ...persistedShot,
              stageReasons: undefined,
              profileSteps: persistedShot.profileSteps ?? session.profileSteps,
              telemetryStartedAt: persistedShot.points?.length ? persistedShot.telemetryStartedAt : session.telemetryStartedAt,
              profileName: session.profileName, profileNameFallback: session.profileNameFallback,
              beverageType: session.beverageType ?? persistedShot.beverageType ?? session.kind,
              totalYield: reconciledShotYield(persistedShot.totalYield, settledYieldBySession.get(session.startedAt)),
              points: reconciledShotPoints(persistedShot.points, session.points),
            })
            settledYieldBySession.delete(session.startedAt)
            if (domainShot.id) shotHistoryCache.current.set(domainShot.id, domainShot)
            setModel((current) => ({ ...current, previousShot: domainShot }))
            setShotHistory((current) => [domainShot, ...current.filter((candidate) => candidate.id !== domainShot.id && candidate.id !== `live:${session.startedAt}`)])
            setPreviousShotStatus('loaded')
          } else if (attempt < 2) schedulePersistedShotRefresh(session, attempt + 1)
        }).catch(() => { if (!disposed && attempt < 2) schedulePersistedShotRefresh(session, attempt + 1) })
      }, 800 * (attempt + 1))
    }

    const updateLocalShotYield = (localShotId: string, startedAt: number, weight: number) => {
      const totalYield = weight.toFixed(1)
      setLiveBrew((current) => withSettledLiveYield(current, startedAt, weight))
      setModel((current) => current.previousShot?.id === localShotId
        ? { ...current, previousShot: { ...current.previousShot, totalYield } }
        : current)
      setShotHistory((current) => current.map((shot) => shot.id === localShotId ? { ...shot, totalYield } : shot))
      const cachedShot = shotHistoryCache.current.get(localShotId)
      if (cachedShot) shotHistoryCache.current.set(localShotId, { ...cachedShot, totalYield })
    }

    const finishPendingYield = () => {
      const pending = pendingYieldFinalization
      if (!pending) return
      if (pending.timeout !== null) window.clearTimeout(pending.timeout)
      settledYieldBySession.set(pending.session.startedAt, pending.displayWeight)
      pendingYieldFinalization = null
      schedulePersistedShotRefresh(pending.session)
    }

    const completeLiveShot = (interrupted = false) => {
      const session = liveShotSession.current
      if (!session) return
      completedSession = session
      liveShotSession.current = null
      brewSkipTransition.current = null
      brewStopRequestInFlight.current = false
      brewSkipRequestInFlight.current = false
      setBrewStopPending(false)
      setBrewSkipPending(false)
      let points = [...session.points]
      const elapsedMs = points.at(-1)?.elapsedMs ?? 0
      if (session.kind === 'cleaning') {
        if (shouldPlayCompletionCue({ kind: session.kind, interrupted, elapsedMs, hasExtraction: false })) void playCompletionSound()
        setLiveBrew({ active: false, visible: false, startedAt: session.startedAt, kind: 'cleaning', profileName: session.profileName, profileNameFallback: session.profileNameFallback, elapsedMs, points })
        pendingCleaningSequence.current = null
        setCleaningPreparedProfileId(null)
        const restorePatch = cleaningRestoreWorkflow.current
        if (restorePatch) {
          Promise.resolve().then(async () => {
            if (restorePatch.profile) await setMachineProfile(restorePatch.profile)
            const workflow = await updateWorkflow(restorePatch)
            if (disposed) return
            cleaningRestoreWorkflow.current = null
            setModel((current) => applyWorkflow(current, workflow, profileRecords.current, favoriteAssignments.current, retainedAdHocProfileId.current))
          }).catch(() => {
            if (!disposed) showMachineActionError(t('brew.data.error.cleaningRestoreFailed'))
          })
        }
        return
      }
      if (points.length === 0) {
        setLiveBrew({ active: false, visible: false, startedAt: session.startedAt, kind: 'espresso', profileName: session.profileName, profileNameFallback: session.profileNameFallback, targetYield: session.targetYield, elapsedMs: 0, points })
        return
      }
      const finalWeight = liveShotYield(connectedScale.current ? latestScaleSnapshot.current.weight : undefined, points)
      if (finalWeight !== undefined && points.length > 0) {
        points = points.map((point, index) => index === points.length - 1 ? { ...point, weight: finalWeight } : point)
      }
      session.points = points
      setLiveBrew({ active: false, visible: true, startedAt: session.startedAt, kind: 'espresso', profileName: session.profileName, profileNameFallback: session.profileNameFallback, targetYield: session.targetYield, scaleWeight: finalWeight, elapsedMs, points, profileSteps: session.profileSteps, stageEvidence: [...session.stageEvidence], telemetryStartedAt: session.telemetryStartedAt, stopReason: session.stopReason })

      const hasExtraction = points.some((point) => (point.pressure ?? 0) > 0.5 || (point.flow ?? 0) > 0.1)
      if (!isSuccessfulEspressoCompletion(elapsedMs, hasExtraction)) return
      if (shouldPlayCompletionCue({ kind: session.kind, interrupted, elapsedMs, hasExtraction })) void playCompletionSound()
      const localShot = {
        profileSteps: session.profileSteps,
        stageEvidence: [...session.stageEvidence],
        telemetryStartedAt: session.telemetryStartedAt,
        stopReason: session.stopReason,
        id: `live:${session.startedAt}`,
        profileName: session.profileName, profileNameFallback: session.profileNameFallback,
        timestamp: new Date(session.startedAt).toISOString(),
        totalYield: finalWeight === undefined ? '—' : finalWeight.toFixed(1),
        totalTime: String(Math.max(1, Math.round(elapsedMs / 1000))),
        targetYield: session.targetYield,
        points,
      }
      setModel((current) => ({
        ...current,
        previousShot: localShot,
      }))
      shotHistoryCache.current.set(localShot.id, localShot)
      setShotHistory((current) => [localShot, ...current])
      setPreviousShotStatus('loaded')
      if (finalWeight !== undefined && connectedScale.current) {
        finishPendingYield()
        pendingYieldFinalization = {
          session,
          localShotId: localShot.id,
          state: { bestWeight: finalWeight, lastWeight: finalWeight, stableSamples: 0, previousFlow: points.at(-1)?.weightFlow },
          displayWeight: finalWeight,
          timeout: null,
        }
        pendingYieldFinalization.timeout = window.setTimeout(finishPendingYield, 4_000)
      } else {
        schedulePersistedShotRefresh(session)
      }
    }

    const refreshConnectedScale = () => {
      connectedScale.current = true
      if (localScaleFixture) {
        setScale(localScaleFixture)
        return
      }
      setScale((current) => current.status === 'connected' ? current : { ...current, status: 'connected' })
      refreshConnectedDevices().then((devices) => {
        if (disposed) return
        const connectedScale = devices.find((device) => device.type === 'scale' && device.state === 'connected')
        setScale(current => withScaleConnection(current, { status: 'connected', id: connectedScale?.id, name: connectedScale?.name || t('brew.data.scale.fallbackName') }))
      }).catch(() => undefined)
    }

    refreshConnectedDevices().catch(() => undefined)

    const refreshPreferredScale = () => getSettings().then((settings) => {
      if (!disposed) {
        rememberTarePolicy(settings.blockTareDuringShot)
        preferredScaleId.current = settings.preferredScaleId?.trim() || null
        backgroundScaleSearch.refresh()
      }
    }).catch(() => undefined)
    void refreshPreferredScale()

    const latestShotRequest = getLatestShot()
      .then((shot) => ({ shot, failed: false }))
      .catch(() => ({ shot: null, failed: true }))
    const shotHistoryRequest = getShotHistory()
      .then((history) => ({ history, failed: false }))
      .catch(() => ({ history: null, failed: true }))
    const machineSettingsRequest = getMachineSettings().catch(() => null)

    Promise.all([getWorkflow(), machineSettingsRequest, getProfiles(), getFavoriteAssignments().catch(() => null), latestShotRequest, shotHistoryRequest])
      .then(async ([initialWorkflow, machineSettings, records, assignments, latestShot, historyResult]) => {
        if (disposed) return
        profileRecords.current = records
        favoriteAssignments.current = assignments
        let workflow = rememberFlushDuration(initialWorkflow)
        const rinsePatch = machineSettings && rinseWorkflowPatchFromMachineSettings(workflow, machineSettings)
        if (rinsePatch) {
          try {
            workflow = rememberFlushDuration(await updateWorkflow(rinsePatch))
            if (disposed) return
          } catch {
            workflow = initialWorkflow
          }
        }
        const domainProfiles = profileRecordsToDomain(records, workflow, fixtureProfiles)
        const slots = resolveFavoriteProfileSlots(domainProfiles, assignments)
        const activeProfile = activeProfileForWorkflow(domainProfiles, records, workflow)
        if (activeProfile) storeLastSelectedProfileIdLocally(activeProfile.id)
        retainedAdHocProfileId.current = activeProfile && !slots.includes(activeProfile.id) ? activeProfile.id : null
        allProfilesRef.current = domainProfiles
        setAllProfiles(domainProfiles)
        setFavoriteProfileSlots(slots)
        const latestDomainShot = latestShot.shot ? shotToDomain(latestShot.shot) : null
        const history = historyResult.history?.items.map(shotToDomain) ?? []
        const reconciledHistory = latestDomainShot
          ? [latestDomainShot, ...history.filter((shot) => shot.id !== latestDomainShot.id)]
          : history
        shotHistoryCache.current.clear()
        if (latestDomainShot?.id) shotHistoryCache.current.set(latestDomainShot.id, latestDomainShot)
        setShotHistory(reconciledHistory)
        setModel((current) => ({ ...withHotWaterReadback(applyWorkflow(current, workflow, records, assignments, retainedAdHocProfileId.current)), previousShot: latestDomainShot }))
        hotWaterWorkflow = workflow
        hotWaterWorkflowLoaded = true
        reconcileHotWater()
        setPreviousShotStatus(latestShot.failed && historyResult.failed ? 'error' : reconciledHistory.length ? 'loaded' : 'empty')
        setConnection('connected')
      })
      .catch(() => {
        if (disposed) return
        const assignments = storedFixtureFavoriteAssignments()
        const slots = resolveFavoriteProfileSlots(fixtureProfiles, assignments)
        favoriteAssignments.current = assignments
        const activeProfileId = resolveRememberedProfileId(fixtureProfiles.map((profile) => profile.id), storedLastSelectedProfileId(), latestModel.current.activeProfileId) ?? latestModel.current.activeProfileId
        retainedAdHocProfileId.current = activeProfileId && !slots.includes(activeProfileId) ? activeProfileId : null
        allProfilesRef.current = fixtureProfiles
        setAllProfiles(fixtureProfiles)
        setFavoriteProfileSlots(slots)
        setConnection('fixture')
        updateMachineConnection('fixture')
        setPreviousShotStatus('fixture')
        const fixtureShot = brewingFixture.previousShot ? { ...brewingFixture.previousShot, id: 'fixture-latest' } : null
        shotHistoryCache.current.clear()
        if (fixtureShot) shotHistoryCache.current.set(fixtureShot.id, fixtureShot)
        setShotHistory(fixtureShot ? [fixtureShot] : [])
        setModel((current) => ({
          ...current,
          profiles: carouselProfiles(fixtureProfiles, assignments, activeProfileId, retainedAdHocProfileId.current),
          activeProfileId,
          previousShot: fixtureShot,
        }))
      })

    const shotSettings = subscribe<HotWaterShotSettings>('/machine/shotSettings', (frame) => {
      if (disposed) return
      if (hotWaterSettings.observe(frame)) {
        setModel(withHotWaterReadback)
        reconcileHotWater()
      }
    }, (connected) => {
      if (!connected) hotWaterSettings.disconnect()
    })

    const shotState = subscribe<ShotStateEvent>('/machine/shotState', (event) => {
      if (disposed || !event.shotId || !Number.isFinite(Date.parse(event.timestamp ?? ''))) return
      const evidence = weightAdvanceEvidence(event), stopReason = recordedStopReason(event)
      if (evidence || stopReason) saveStageEvidence(evidenceSource, event.shotId, { events: evidence ? [evidence] : [], stopReason })
      const session = liveShotSession.current ?? completedSession
      const timestamp = Date.parse(event.timestamp!)
      if (!session || (session.shotId && session.shotId !== event.shotId) || timestamp < session.startedAt || (!liveShotSession.current && timestamp > (session.telemetryStartedAt ?? session.startedAt) + (session.points.at(-1)?.elapsedMs ?? 0) + 5000)) return
      session.shotId = event.shotId
      const saved = readStageEvidence(evidenceSource, event.shotId)
      // Preserve local manual requests when the shot-state stream supplies its ID.
      saveStageEvidence(evidenceSource, event.shotId, { events: [...session.stageEvidence, ...(saved?.events ?? [])], stopReason })
      session.stageEvidence = readStageEvidence(evidenceSource, event.shotId)?.events ?? session.stageEvidence
      session.stopReason = stopReason ?? session.stopReason
      setLiveBrew(current => current.startedAt === session.startedAt ? { ...current, stageEvidence: [...session.stageEvidence], stopReason: session.stopReason } : current)
    }, () => undefined)

    const machine = subscribe<MachineSnapshot>('/machine/snapshot', (snapshot) => {
      if (machineConnectionRef.current !== 'connected') return
      const hasMachineState = Boolean(typeof snapshot.state === 'string' ? snapshot.state : snapshot.state?.state)
      if (hasMachineState) {
        tareSafety.current.machineKnown = true
        tareSafety.current.shotActive = observeTareShotState(tareSafety.current.shotActive, snapshot)
          || Boolean(brewSkipTransition.current && liveShotSession.current?.kind === 'espresso')
        tareSafety.current.preparing = shouldAutoTareAtShotStart(snapshot)
        setScaleTareDisabled(scaleTareBlocked(tareSafety.current))
      }
      pendingStopRequest.current?.evidence.observe(snapshot, liveShotSession.current)
      if (snapshot.timestamp && Number.isFinite(Date.parse(snapshot.timestamp)) && (!latestMachineTimestamp.current || Date.parse(snapshot.timestamp) > Date.parse(latestMachineTimestamp.current))) latestMachineTimestamp.current = snapshot.timestamp
      const machineState = (typeof snapshot.state === 'string' ? snapshot.state : snapshot.state?.state)?.toLowerCase()
      const wasIdle = hotWaterMachineState === 'idle'
      hotWaterMachineState = machineState
      if (!wasIdle && machineState === 'idle') reconcileHotWater()
      machineNeedsWater.current = machineState === 'needswater'
      const operationKind = operationKindForSnapshot(snapshot)
      if (operationKind) {
        utilityDismissal.cancel()
        const now = snapshotTime(snapshot.timestamp)
        let session = utilityOperationSession.current
        if (!session || session.kind !== operationKind) {
          session = {
            kind: operationKind,
            startedAt: utilityTimerStartedAt(operationKind, undefined, snapshot.state, now),
            lastAt: now,
            previousFlow: Math.max(0, snapshot.flow ?? 0),
            volumeMl: 0,
            weightGrams: operationKind === 'hotWater' && connectedScale.current ? 0 : undefined,
          }
          utilityOperationSession.current = session
          setLiveBrew((current) => current.active ? current : { ...current, visible: false })
        } else {
          const outputWasAlreadyRunning = session.startedAt !== undefined
          session.startedAt = utilityTimerStartedAt(operationKind, session.startedAt, snapshot.state, now)
          const flow = Math.max(0, snapshot.flow ?? 0)
          const elapsedSeconds = Math.max(0, Math.min(2, (now - session.lastAt) / 1000))
          if (operationKind === 'hotWater' && outputWasAlreadyRunning) {
            session.volumeMl += (session.previousFlow + flow) / 2 * elapsedSeconds
          }
          session.lastAt = Math.max(session.lastAt, now)
          session.previousFlow = flow
        }
        const model = latestModel.current
        setUtilityOperation({
          kind: operationKind,
          elapsedMs: utilityElapsedMs(session.startedAt, now),
          flow: Math.max(0, snapshot.flow ?? 0),
          temperature: operationKind === 'steam' ? snapshot.steamTemperature : operationKind === 'flush' ? snapshot.mixTemperature ?? snapshot.groupTemperature : undefined,
          targetTemperature: operationKind === 'hotWater' ? hotWaterTargetTemperature(hotWaterSettings.readback(), hotWaterWorkflow) : undefined,
          volumeMl: session.volumeMl,
          scaleConnected: operationKind === 'hotWater' && connectedScale.current,
          weightGrams: operationKind === 'hotWater' ? session.weightGrams : undefined,
          targetDuration: operationKind === 'flush' ? latestFlushDuration.current : operationKind === 'steam' ? metricNumber(model, 'steam', 'duration') : undefined,
          targetVolume: operationKind === 'hotWater' ? metricNumber(model, 'water', 'volume') : undefined,
        })
      } else if (utilityOperationSession.current) {
        if (utilityOperationSession.current.kind === 'hotWater') {
          const finalWeight = normalizedLiveScaleWeight(latestScaleSnapshot.current.weight)
          if (finalWeight !== undefined) setDisplayedScaleWeight(finalWeight)
        }
        utilityOperationSession.current = null
        utilityDismissal.finish()
      }
      const skipObservation = observeSkipTransition(snapshot, brewSkipTransition.current, Date.now(), liveShotSession.current !== null)
      brewSkipTransition.current = skipObservation.transition
      const isEspressoExtraction = skipObservation.keepShotActive
      const isEspressoMonitoring = isEspressoMonitoringSnapshot(snapshot, isEspressoExtraction)
      const isCleaning = isCleaningSequenceRun(machineStateForSnapshot(snapshot), isEspressoMonitoring, pendingCleaningSequence.current !== null)
      if (isEspressoMonitoring || isCleaning) {
        utilityDismissal.cancel()
        setUtilityOperation(null)
        const now = snapshotTime(snapshot.timestamp)
        const currentModel = latestModel.current
        const cleaningSequence = pendingCleaningSequence.current
        const profile = isCleaning && cleaningSequence
          ? allProfilesRef.current.find((candidate) => candidate.id === cleaningSequence.profileId)
          : currentModel.profiles.find((candidate) => candidate.id === currentModel.activeProfileId) ?? currentModel.profiles[0]
        if (!liveShotSession.current) {
          finishPendingYield()
          liveShotSession.current = {
            profileSteps: profile?.profileSteps ? cloneJsonData(profile.profileSteps) : undefined,
            stageEvidence: [],
            kind: isCleaning ? 'cleaning' : 'espresso',
            beverageType: isCleaning ? 'cleaning' : profile?.beverageType,
            startedAt: now,
            profileName: isCleaning ? cleaningSequence?.profileName ?? 'Cleaning' : profile?.name ?? 'Espresso',
            profileNameFallback: isCleaning ? (cleaningSequence?.profileName ? undefined : 'cleaning') : (profile?.name ? undefined : 'espresso'),
            targetYield: profile && Number.isFinite(Number(profile.targetYield)) ? Number(profile.targetYield) : undefined,
            stepNames: isCleaning ? cleaningSequence?.stepNames : profile?.stepNames,
            points: [],
          }
          if (!isCleaning) {
            if (shouldAutoTareAtShotStart(snapshot)) void requestScaleTare(true)
            const adHocProfileAtBrewStart = retainedAdHocProfileAtBrewStart(currentModel.activeProfileId, retainedAdHocProfileId.current)
            if (adHocProfileAtBrewStart !== retainedAdHocProfileId.current) {
              retainedAdHocProfileId.current = adHocProfileAtBrewStart
              setModel((current) => ({
                ...current,
                profiles: carouselProfiles(allProfilesRef.current, favoriteAssignments.current, current.activeProfileId, adHocProfileAtBrewStart),
              }))
            }
          }
        }
        const session = liveShotSession.current
        const acceptsShotTelemetry = skipObservation.acceptTelemetry || machineState === 'cleaning'
        const timeline = advanceShotTimeline(now, acceptsShotTelemetry, session.telemetryStartedAt, session.points.at(-1)?.elapsedMs)
        session.telemetryStartedAt = timeline.telemetryStartedAt
        const elapsedMs = timeline.elapsedMs
        if (acceptsShotTelemetry) {
          const stage = shotStage(snapshot.profileFrame, typeof snapshot.state === 'object' ? snapshot.state.substate : undefined, session.stepNames)
          const appended = appendLiveShotSample(session.points, {
            elapsedMs,
            pressure: snapshot.pressure,
            flow: snapshot.flow,
            targetPressure: snapshot.targetPressure,
            targetFlow: snapshot.targetFlow,
            temperature: snapshot.mixTemperature ?? snapshot.groupTemperature,
            weight: latestScaleSnapshot.current.weight,
            weightFlow: latestScaleSnapshot.current.weightFlow,
            ...stage,
          })
          if (appended) session.lastSampleReceivedAt = Date.now()
        }
        setLiveBrew({ active: true, visible: true, startedAt: session.startedAt, kind: session.kind, profileName: session.profileName, profileNameFallback: session.profileNameFallback, targetYield: session.targetYield, scaleWeight: session.kind === 'espresso' ? normalizedLiveScaleWeight(latestScaleSnapshot.current.weight) : undefined, elapsedMs, points: [...session.points], profileSteps: session.profileSteps, stageEvidence: [...session.stageEvidence], telemetryStartedAt: session.telemetryStartedAt, stopReason: session.stopReason })
      } else if (liveShotSession.current) {
        completeLiveShot()
      }

      const readiness = readinessTracker.current.evaluate(snapshot)
      if (readiness === 'sleeping') {
        if (previousReadiness.current !== 'sleeping') void dimDisplay()
        if (!wakeScreenDismissed.current && !sleepRequestInFlight.current) setSleepScreenActive(true)
      } else {
        if (previousReadiness.current === 'sleeping') void restoreDisplay()
        if (readiness !== 'disconnected') wakeScreenDismissed.current = false
        setSleepScreenActive(false)
      }
      previousReadiness.current = readiness
      backgroundScaleSearch.refresh()
      if (readiness !== 'heating') {
        timeToReadyEstimate = null
        setHeatingSeconds(null)
      }
      setModel(current => withHomeMachineDisplay(current, readiness, snapshot.steamTemperature, STEAM_HEATER_READY_C,
        waterTankLevelState(latestTankVolume.current ?? Number.POSITIVE_INFINITY, machineNeedsWater.current, currentWaterThresholds())))
    }, (connected) => {
      snapshotConnected = connected
      if (!connected) {
        tareSafety.current.machineKnown = false
        tareSafety.current.preparing = false
        setScaleTareDisabled(scaleTareBlocked(tareSafety.current))
        pendingStopRequest.current?.evidence.disconnect()
        latestMachineTimestamp.current = undefined
        previousReadiness.current = null
        readinessTracker.current.reset()
        brewSkipTransition.current = null
        completeLiveShot(true)
        utilityOperationSession.current = null
        utilityDismissal.cancel()
        setUtilityOperation(null)
      } else if (machineConnectionRef.current === 'fixture') {
        updateMachineConnection('connecting')
      }
      // A renewed telemetry connection must not retain a five-minute search delay.
      if (connected) backgroundScaleSearch.reset()
      else backgroundScaleSearch.refresh()
      setConnection((current) => connected ? 'connected' : current === 'fixture' ? current : 'disconnected')
    })

    const scale = subscribe<ScaleSnapshot>('/scale/snapshot', (snapshot) => {
      if (localScaleFixture) return
      const displayWeight = liveScaleDisplayWeight(snapshot.weight)
      const liveWeight = normalizedLiveScaleWeight(snapshot.weight)
      if (liveWeight !== undefined || snapshot.weightFlow !== undefined) {
        latestScaleSnapshot.current = {
          weight: liveWeight ?? latestScaleSnapshot.current.weight,
          weightFlow: snapshot.weightFlow ?? latestScaleSnapshot.current.weightFlow,
        }
      }
      if (!scaleStreamConnected.current && (snapshot.status === 'connected' || (displayWeight !== undefined && liveWeight !== undefined))) {
        setAvailableScales(current => current.length ? [] : current)
      }
      if (displayWeight !== undefined && liveWeight !== undefined) {
        scaleStreamConnected.current = true
        connectedScale.current = true
        backgroundScaleSearch.refresh()
        if (utilityOperationSession.current?.kind === 'hotWater') utilityOperationSession.current.weightGrams = liveWeight
        scheduleScaleWeightRender(displayWeight, liveWeight)
      }
      if (pendingYieldFinalization && snapshot.weight !== undefined) {
        const result = observePostShotWeight(pendingYieldFinalization.state, snapshot.weight, snapshot.weightFlow)
        pendingYieldFinalization.state = result.state
        pendingYieldFinalization.displayWeight = result.displayWeight
        updateLocalShotYield(pendingYieldFinalization.localShotId, pendingYieldFinalization.session.startedAt, result.displayWeight)
        if (result.finished) finishPendingYield()
      }
      if (snapshot.status === 'connected') {
        scaleStreamConnected.current = true
        connectedScale.current = true
        backgroundScaleSearch.refresh()
        setUtilityOperation((current) => current?.kind === 'hotWater' ? { ...current, scaleConnected: true } : current)
        refreshConnectedScale()
        return
      }
      if (snapshot.status === 'disconnected') {
        finishPendingYield()
        scaleStreamConnected.current = false
        connectedScale.current = false
        backgroundScaleSearch.refresh()
        latestScaleSnapshot.current = {}
        if (utilityOperationSession.current?.kind === 'hotWater') utilityOperationSession.current.weightGrams = undefined
        setUtilityOperation((current) => current?.kind === 'hotWater' ? { ...current, scaleConnected: false, weightGrams: undefined } : current)
        setScale((current) => current.status === 'searching' ? current : withScaleConnection(current, { status: 'disconnected' }))
        return
      }
    }, (socketConnected) => {
      if (!socketConnected) scaleStreamConnected.current = false
    })

    const water = subscribe<WaterLevels>('/machine/waterLevels', (levels) => {
      if (levels.currentLevel === undefined) return
      const sensorLevel = levels.currentLevel
      const volume = tankMillilitres(sensorLevel)
      const levelPercent = Math.max(0, Math.min(100, sensorLevel / WATER_TANK_SENSOR_FULL_MM * 100))
      const tankState = waterTankLevelState(volume, machineNeedsWater.current, currentWaterThresholds())
      latestTankVolume.current = volume
      setModel(current => withHomeTankDisplay(current, String(volume), levelPercent, tankState))
    }, () => undefined)

    const timeToReady = subscribe<TimeToReadyFrame>('/plugins/time-to-ready.reaplugin/timeToReady', (frame) => {
      const remainingTimeMs = frame.remainingTimeMs
      if (
        machineConnectionRef.current !== 'connected'
        || previousReadiness.current !== 'heating'
        || frame.status !== 'heating'
        || typeof remainingTimeMs !== 'number'
        || !Number.isFinite(remainingTimeMs)
        || remainingTimeMs <= 0
      ) {
        timeToReadyEstimate = null
        setHeatingSeconds(null)
        return
      }
      const now = Date.now()
      timeToReadyEstimate = { deadline: now + remainingTimeMs, receivedAt: now }
      setHeatingSeconds(Math.min(300, Math.ceil(remainingTimeMs / 1000)))
    }, () => undefined)

    const heatingCountdown = window.setInterval(() => {
      if (!timeToReadyEstimate || Date.now() - timeToReadyEstimate.receivedAt > 8000) {
        timeToReadyEstimate = null
        setHeatingSeconds(null)
        return
      }
      setHeatingSeconds(Math.min(300, Math.max(0, Math.round((timeToReadyEstimate.deadline - Date.now()) / 1000))))
    }, 1000)

    const refreshWorkflow = window.setInterval(() => {
      getWorkflow().then((workflow) => {
        if (disposed) return
        hotWaterWorkflow = workflow
        hotWaterWorkflowLoaded = true
        reconcileHotWater()
        if (disposed || liveShotSession.current || (workflow.profile?.beverage_type?.toLowerCase() === 'cleaning' && cleaningRestoreWorkflow.current)) return
        setModel((current) => withHotWaterReadback(applyWorkflow(current, rememberFlushDuration(workflow), profileRecords.current, favoriteAssignments.current, retainedAdHocProfileId.current)))
      }).catch(() => undefined)
    }, 15000)

    const refreshDeviceConnections = window.setInterval(() => {
      refreshConnectedDevices().catch(() => undefined)
    }, 3000)

    const refreshPreferredScaleSetting = window.setInterval(() => {
      void refreshPreferredScale()
    }, 30000)

    backgroundScaleSearch.refresh()

    return () => {
      disposed = true
      utilityDismissal.cancel()
      pendingStopRequest.current = null
      backgroundScaleSearch.dispose()
      document.removeEventListener('visibilitychange', resumeScaleSearch)
      window.clearInterval(refreshWorkflow)
      window.clearInterval(refreshDeviceConnections)
      window.clearInterval(refreshPreferredScaleSetting)
      window.clearInterval(heatingCountdown)
      if (latestShotRefreshTimeout !== null) window.clearTimeout(latestShotRefreshTimeout)
      const pendingYieldTimeout = pendingYieldFinalization?.timeout
      if (pendingYieldTimeout !== null && pendingYieldTimeout !== undefined) window.clearTimeout(pendingYieldTimeout)
      if (feedbackTimeout.current !== null) window.clearTimeout(feedbackTimeout.current)
      if (actionErrorTimeout.current !== null) window.clearTimeout(actionErrorTimeout.current)
      if (scaleRenderFrame !== null) window.cancelAnimationFrame(scaleRenderFrame)
      machine.close(); scale.close(); water.close(); timeToReady.close(); shotSettings.close(); shotState.close()
    }
  }, [])

  const toggleSleep = async () => {
    if (sleepRequestInFlight.current) return
    if (connection !== 'connected' || machineConnection !== 'connected') {
      if (model.readiness === 'sleeping') {
        wakeScreenDismissed.current = true
        setSleepScreenActive(false)
        void restoreDisplay()
        showMachineActionError(t('brew.data.error.sleepScreenDismissedDisconnected'))
      } else {
        showMachineActionError(t('brew.data.error.connectGatewayRequired'))
      }
      return
    }

    sleepRequestInFlight.current = true
    setSleepPending(true)
    showMachineActionError(null)
    try {
      if (model.readiness === 'sleeping') {
        wakeScreenDismissed.current = true
        setSleepScreenActive(false)
        void restoreDisplay()
        await setMachineState('idle')
      } else {
        await sleepMachineWithConfiguredScalePolicy({ setMachineState })
        setSleepScreenActive(true)
        void dimDisplay()
      }
    } catch {
      if (model.readiness === 'sleeping') {
        wakeScreenDismissed.current = true
        setSleepScreenActive(false)
        void restoreDisplay()
      } else {
        setSleepScreenActive(false)
        void restoreDisplay()
      }
      showMachineActionError(t('brew.data.error.sleepRejected'))
    } finally {
      sleepRequestInFlight.current = false
      setSleepPending(false)
    }
  }

  const wakeMachine = async () => {
    if (sleepRequestInFlight.current) return
    sleepRequestInFlight.current = true
    wakeScreenDismissed.current = true
    setSleepScreenActive(false)
    setSleepPending(true)
    showMachineActionError(null)
    const restorePromise = restoreDisplay()
    if (connection !== 'connected' || machineConnection !== 'connected') {
      await restorePromise
      sleepRequestInFlight.current = false
      setSleepPending(false)
      showMachineActionError(t('brew.data.error.sleepScreenDismissedDisconnected'))
      return
    }
    try {
      await setMachineState('idle')
      await restorePromise
    } catch {
      await restorePromise
      showMachineActionError(t('brew.data.error.wakeRejected'))
    } finally {
      sleepRequestInFlight.current = false
      setSleepPending(false)
    }
  }

  const searchForScale = async () => {
    if (manualScaleSearchInFlight.current) return
    manualScaleSearchInFlight.current = true
    setAvailableScales([])
    showMachineActionError(null)
    setScale((current) => ({ ...current, status: 'searching' }))
    try {
      const { scanned, devices } = await runScaleScan()
      const activeScale = devices.find((device) => device.type === 'scale' && device.state === 'connected')
      const connected = scaleConnectionIsActive(Boolean(activeScale), scaleStreamConnected.current)
      connectedScale.current = connected
      if (!connected) {
        const choices = scalePickerChoices(scanned, devices, preferredScaleId.current)
        setAvailableScales(choices.map(d => ({ ...d, name: d.name || t('brew.data.scale.unknownName') })))
      }
      setScale(current => connected
        ? { status: 'connected', id: activeScale?.id ?? current.id, name: activeScale?.name || current.name || t('brew.data.scale.fallbackName') }
        : { status: 'disconnected' })
    } catch {
      if (scaleStreamConnected.current) {
        setScale(current => ({ ...current, status: 'connected' }))
        return
      }
      setScale({ status: 'disconnected' })
      showMachineActionError(t('brew.data.error.scaleSearchFailed'))
    } finally {
      manualScaleSearchInFlight.current = false
    }
  }

  const connectToScale = async (deviceId: string) => {
    if (scaleConnectPendingId) return
    const selected = availableScales.find((candidate) => candidate.id === deviceId)
    if (!selected) return
    setScaleConnectPendingId(deviceId)
    showMachineActionError(null)
    try {
      await connectDevice(deviceId)
      const devices = await getDevices()
      const activeScale = devices.find((device) => device.type === 'scale' && device.state === 'connected' && device.id === deviceId)
      connectedScale.current = true
      setScale({ status: 'connected', id: deviceId, name: activeScale?.name || selected.name })
      setAvailableScales([])
    } catch {
      showMachineActionError(t('brew.data.feedback.scaleConnectFailed', { name: selected.name }))
    } finally {
      setScaleConnectPendingId(null)
    }
  }

  const dismissScalePicker = () => {
    if (scaleConnectPendingId) return
    setAvailableScales([])
  }

  const prepareCleaningSequence = async (profileId: string) => {
    if (cleaningStartInFlight.current || liveShotSession.current) return false
    const profile = allProfilesRef.current.find((candidate) => candidate.id === profileId && isCleaningProfile(candidate))
    const record = profileRecords.current.find((candidate) => (candidate.id || candidate.profile?.title) === profileId)
    if (!profile || !record?.profile?.steps?.length) {
      showMachineActionError(t('brew.data.error.cleaningSequenceUnavailable'))
      return false
    }
    if (connection !== 'connected' || machineConnection !== 'connected') {
      showMachineActionError(t('brew.data.error.connectBeforeCleaningLoad'))
      return false
    }

    cleaningStartInFlight.current = true
    setCleaningStartPending(true)
    setCleaningPreparedProfileId(null)
    showMachineActionError(null)
    try {
      if (!cleaningRestoreWorkflow.current) cleaningRestoreWorkflow.current = cleaningRestorePatch(await getWorkflow())
      const selectionPatch = workflowValuesForProfile(record, profile).patch
      const executionProfile = profileForCleaningShortcut(selectionPatch.profile ?? record.profile)
      await prepareCleaningProfileForEspressoStart(executionProfile, {
        selectWorkflow: (profileToSelect) => updateWorkflow({ ...selectionPatch, profile: profileToSelect }),
        uploadProfile: setMachineProfile,
      })
      pendingCleaningSequence.current = { profileId, profileName: profile.name, stepNames: profile.stepNames }
      setCleaningPreparedProfileId(profileId)
      return true
    } catch {
      pendingCleaningSequence.current = null
      const restorePatch = cleaningRestoreWorkflow.current
      cleaningRestoreWorkflow.current = null
      if (restorePatch) {
        try {
          if (restorePatch.profile) await setMachineProfile(restorePatch.profile)
          await updateWorkflow(restorePatch)
        } catch {
          // The original profile remains the desired recovery target in Decaid.
        }
      }
      showMachineActionError(t('brew.data.error.cleaningLoadFailed'))
      return false
    } finally {
      cleaningStartInFlight.current = false
      setCleaningStartPending(false)
    }
  }

  const cancelCleaningSequence = async () => {
    if (cleaningStartInFlight.current || liveShotSession.current) return false
    const restorePatch = cleaningRestoreWorkflow.current
    if (!restorePatch) {
      pendingCleaningSequence.current = null
      setCleaningPreparedProfileId(null)
      return true
    }

    cleaningStartInFlight.current = true
    setCleaningStartPending(true)
    showMachineActionError(null)
    try {
      if (restorePatch.profile) await setMachineProfile(restorePatch.profile)
      const workflow = await updateWorkflow(restorePatch)
      cleaningRestoreWorkflow.current = null
      pendingCleaningSequence.current = null
      setCleaningPreparedProfileId(null)
      setModel((current) => applyWorkflow(current, workflow, profileRecords.current, favoriteAssignments.current, retainedAdHocProfileId.current))
      return true
    } catch {
      showMachineActionError(t('brew.data.error.previousProfileRestoreFailed'))
      return false
    } finally {
      cleaningStartInFlight.current = false
      setCleaningStartPending(false)
    }
  }

  const stopEspresso = async () => {
    const demoSession = demoBrewSession.current
    if (demoSession) {
      finishDemoBrew(demoSession, Date.now() - demoSession.startedAt, false)
      return
    }
    if (brewStopRequestInFlight.current || !liveShotSession.current) return
    if (connection !== 'connected' || machineConnection !== 'connected') {
      showMachineActionError(t('brew.data.error.stopDisconnected'))
      return
    }
    brewStopRequestInFlight.current = true
    brewSkipTransition.current = null
    setBrewStopPending(true)
    showMachineActionError(null)
    const session = liveShotSession.current
    const request = { session, evidence: createStopObservation(session, latestMachineTimestamp.current) }
    pendingStopRequest.current = request
    const result = await requestMachineStop({
      sendIdle: () => setMachineState('idle'),
      observation: () => pendingStopRequest.current === request ? request.evidence.status(liveShotSession.current) : 'superseded',
      wait: (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
    })
    if (pendingStopRequest.current !== request) return
    pendingStopRequest.current = null
    if (liveShotSession.current && liveShotSession.current !== session) return
    brewStopRequestInFlight.current = false
    setBrewStopPending(false)
    if (result === 'confirmed') return
    showMachineActionError(result === 'disconnected' || result === 'superseded'
      ? t('brew.data.error.stopTrackingLost')
      : result === 'failed' ? t('brew.data.error.stopFailed')
        : t('brew.data.error.stopUnconfirmed'))
  }

  const skipBrewStage = async (): Promise<boolean> => {
    if (brewSkipRequestInFlight.current || !liveShotSession.current) return false
    if (connection !== 'connected' || machineConnection !== 'connected') {
      showMachineActionError(t('brew.data.error.skipDisconnected'))
      return false
    }
    brewSkipRequestInFlight.current = true
    const session = liveShotSession.current
    const frame = session.points.at(-1)?.stageIndex
    // Use the telemetry clock; the tablet and browser wall clocks can differ.
    const requestedAt = (session.telemetryStartedAt ?? session.startedAt) + (session.points.at(-1)?.elapsedMs ?? 0)
      + Math.max(0, Date.now() - (session.lastSampleReceivedAt ?? Date.now()))
    brewSkipTransition.current = beginSkipTransition(liveShotSession.current.points.at(-1)?.stageIndex, Date.now())
    setBrewSkipPending(true)
    showMachineActionError(null)
    try {
      await setMachineState('skipStep')
      if (frame !== undefined && session.telemetryStartedAt !== undefined) {
        // Store an accepted request; the analyser still requires a matching
        // observed boundary, and rejects requests arriving after that boundary.
        session.stageEvidence.push({ frame, timestamp: requestedAt, reason: 'manual' })
        if (session.shotId) saveStageEvidence(getDecaidEndpoints().apiBase, session.shotId, { events: session.stageEvidence, stopReason: session.stopReason })
        setLiveBrew(current => current.startedAt === session.startedAt ? { ...current, stageEvidence: [...session.stageEvidence] } : current)
      }
      return true
    } catch {
      brewSkipTransition.current = null
      showMachineActionError(t('brew.data.error.skipRejected'))
      return false
    } finally {
      brewSkipRequestInFlight.current = false
      setBrewSkipPending(false)
    }
  }

  const showSettingFeedback = (feedback: SettingFeedback) => {
    if (feedbackTimeout.current !== null) window.clearTimeout(feedbackTimeout.current)
    setSettingFeedback(feedback)
    setSettingFeedbackVisible(true)
    feedbackTimeout.current = window.setTimeout(() => {
      setSettingFeedbackVisible(false)
      feedbackTimeout.current = null
    }, 5000)
  }

  const updateMachineSetting = async (setting: EditableMachineSetting, value: number) => {
    if (connection !== 'connected') {
      showSettingFeedback({ status: 'error', message: t('brew.data.error.connectBeforeMachineSettings') })
      return
    }
    const settings = {
      hotWaterVolume: { label: t('brew.data.label.hotWaterYield'), patch: { hotWaterData: { volume: value } }, sharedKey: 'last-hot-water-volume' },
      hotWaterTemperature: { label: t('brew.data.label.hotWaterTemperature'), patch: { hotWaterData: { targetTemperature: value } }, sharedKey: 'last-hot-water-temp' },
      hotWaterDuration: { label: t('brew.data.label.hotWaterMaxDuration'), patch: { hotWaterData: { duration: value } } },
      steamTemperature: { label: t('brew.data.label.steamTemperature'), patch: { steamSettings: { targetTemperature: value } } },
      steamDuration: { label: t('brew.data.label.steamDuration'), patch: { steamSettings: { duration: value } }, sharedKey: 'last-steam-duration' },
      steamFlow: { label: t('brew.data.label.steamFlow'), patch: { steamSettings: { flow: value } }, sharedKey: 'last-steam-flow' },
    } as const
    const update = settings[setting]
    showSettingFeedback({ status: 'saving', message: t('brew.data.feedback.saving', { name: update.label }) })
    try {
      const isHotWater = setting === 'hotWaterVolume' || setting === 'hotWaterTemperature' || setting === 'hotWaterDuration'
      const workflow = await (isHotWater ? hotWaterSettings.save(update.patch) : updateWorkflow(update.patch))
      setModel((current) => applyWorkflow(current, workflow, profileRecords.current, favoriteAssignments.current, retainedAdHocProfileId.current))
      if (!isHotWater && 'sharedKey' in update) await setSharedSetting(update.sharedKey, value)
      showSettingFeedback({ status: 'saved', message: t('brew.data.feedback.settingSaved', { name: update.label }) })
    } catch {
      showSettingFeedback({ status: 'error', message: t('brew.data.feedback.saveFailed', { name: update.label }) })
    }
  }

  const updateProfileSetting = async (profileId: string, setting: EditableProfileSetting, value: number) => {
    if (connection !== 'connected') {
      showSettingFeedback({ status: 'error', message: t('brew.data.error.connectBeforeProfileSettings') })
      return
    }
    const record = profileRecords.current.find((candidate) => candidate.id === profileId)
    const currentProfile = allProfiles.find((profile) => profile.id === profileId)
    if (!record?.profile?.steps?.length || !currentProfile) {
      showSettingFeedback({ status: 'error', message: t('brew.data.error.profileNotEditable') })
      return
    }
    const nextProfile = { ...currentProfile, [setting]: String(value) }
    const { patch, metadata } = workflowValuesForProfile(record, nextProfile)
    showSettingFeedback({ status: 'saving', message: t('brew.data.feedback.saving', { name: currentProfile.name }) })
    let workflow
    try {
      workflow = await updateWorkflow(patch)
      setModel((current) => applyWorkflow(current, workflow!, profileRecords.current, favoriteAssignments.current, retainedAdHocProfileId.current))
    } catch {
      showSettingFeedback({ status: 'error', message: t('brew.data.feedback.applyFailed', { name: currentProfile.name }) })
      return
    }
    try {
      const savedRecord = await updateProfileMetadata(profileId, metadata)
      profileRecords.current = profileRecords.current.map((candidate) => candidate.id === profileId ? savedRecord : candidate)
      const domainProfiles = profileRecordsToDomain(profileRecords.current, workflow, fixtureProfiles)
      allProfilesRef.current = domainProfiles
      setAllProfiles(domainProfiles)
      setFavoriteProfileSlots(resolveFavoriteProfileSlots(domainProfiles, favoriteAssignments.current))
      setModel((current) => applyWorkflow(current, workflow, profileRecords.current, favoriteAssignments.current, retainedAdHocProfileId.current))
      showSettingFeedback({ status: 'saved', message: t('brew.data.feedback.savedAndApplied', { name: currentProfile.name }) })
    } catch {
      showSettingFeedback({ status: 'error', message: t('brew.data.feedback.appliedButDefaultsNotRecorded', { name: currentProfile.name }) })
    }
  }

  const profileRecordForEditing = (profileId: string) => {
    const stored = profileRecords.current.find((candidate) => candidate.id === profileId)
    if (stored?.profile?.steps?.length) return stored
    const profile = allProfilesRef.current.find((candidate) => candidate.id === profileId)
    if (!profile) return undefined
    const targetYield = Number(profile.targetYield)
    const temperature = Number(profile.temperature)
    return {
      id: profile.id,
      profile: {
        version: '2.1',
        title: profile.category ? `${profile.category} / ${profile.name}` : profile.name,
        notes: profile.description ?? '',
        author: '',
        beverage_type: profile.beverageType ?? 'espresso',
        target_weight: Number.isFinite(targetYield) ? targetYield : null,
        target_volume: 0,
        target_volume_count_start: 0,
        tank_temperature: 0,
        steps: [{
          name: profile.stepNames?.[0] ?? t('brew.stage.extractionFallback'),
          pump: 'pressure',
          transition: 'fast',
          pressure: 9,
          temperature: Number.isFinite(temperature) ? temperature : 93,
          sensor: 'coffee',
          seconds: Math.max(1, Math.round((profile.targetPoints?.at(-1)?.elapsedMs ?? 30_000) / 1000)),
          volume: 0,
          weight: Number.isFinite(targetYield) ? targetYield : null,
        }],
      },
      visibility: 'visible',
      metadata: { description: profile.description },
      isDefault: true,
    } satisfies DecaidProfileRecord
  }

  const applySavedActiveProfile = async (
    savedRecord: DecaidProfileRecord,
    savedProfile: BrewProfile,
    sourceProfileId: string | undefined,
    overwriteSource: boolean,
    records: DecaidProfileRecord[],
  ) => {
    const patch = workflowPatchForSavedActiveProfile(savedRecord, savedProfile, sourceProfileId, latestModel.current.activeProfileId, overwriteSource)
    if (!patch) return false
    const workflow = await updateWorkflow(patch)
    setModel((current) => applyWorkflow(current, workflow, records, favoriteAssignments.current, retainedAdHocProfileId.current))
    return true
  }

  const saveProfileDraft = async (profile: DecaidProfile, sourceProfileId: string | undefined, overwriteSource: boolean, metadata?: Record<string, unknown> | null) => {
    if (!profile.title?.trim() || !profile.steps?.length) {
      const message = t('brew.data.error.profileNameAndStageRequired')
      showSettingFeedback({ status: 'error', message })
      throw new Error(message)
    }
    showSettingFeedback({ status: 'saving', message: t('brew.data.feedback.saving', { name: profile.title }) })
    try {
      const author = connection === 'fixture'
        ? 'user'
        : profileAuthorForAccount(await getDecentAccountStatus().catch(() => null))
      const authoredProfile = { ...profile, author }
      const sourceRecord = sourceProfileId ? profileRecords.current.find((candidate) => candidate.id === sourceProfileId) : undefined
      const shouldOverwrite = overwriteSource && sourceRecord?.isDefault === false
      metadata = librarySaveMetadata(metadata, sourceRecord, shouldOverwrite, new Date().toISOString())
      if (overwriteSource && !shouldOverwrite) {
        throw new Error(t('brew.data.error.protectedProfileCopyRequired'))
      }
      const expectedParentId = shouldOverwrite ? sourceRecord?.parentId ?? null : sourceProfileId ?? null

      const previousFavoriteSlots = shouldOverwrite && sourceProfileId
        ? resolveFavoriteProfileSlots(allProfilesRef.current, favoriteAssignments.current)
        : []
      const rememberUpdatedReferences = async (savedRecord: DecaidProfileRecord) => {
        if (!shouldOverwrite || !sourceProfileId || !savedRecord.id || savedRecord.id === sourceProfileId) return
        const nextSlots = previousFavoriteSlots.map((profileId) => profileId === sourceProfileId ? savedRecord.id! : profileId)
        if (previousFavoriteSlots.includes(sourceProfileId)) {
          const assignments = favoriteAssignmentsForSlots(nextSlots)
          if (connection !== 'fixture') await setSharedSetting('favorite-profiles', assignments)
          else {
            try { window.localStorage.setItem(localFavoriteStorageKey, JSON.stringify(nextSlots)) }
            catch { /* Fixture persistence is optional. */ }
          }
          favoriteAssignments.current = assignments
        }
      }

      if (connection === 'fixture') {
        const savedRecord: DecaidProfileRecord = {
          ...sourceRecord,
          id: `local-${createId()}`,
          parentId: expectedParentId,
          profile: authoredProfile,
          metadata: metadata ?? null,
          visibility: 'visible',
          isDefault: false,
        }
        assertVerifiedProfileRecord(authoredProfile, metadata, expectedParentId, savedRecord)
        await rememberUpdatedReferences(savedRecord)
        profileRecords.current = shouldOverwrite && sourceProfileId
          ? [...profileRecords.current.filter((candidate) => candidate.id !== sourceProfileId), savedRecord]
          : [...profileRecords.current, savedRecord]
        const storedProfileIds = new Set(profileRecords.current.map((record) => record.id).filter((id): id is string => Boolean(id)))
        const fixtureFallback = allProfilesRef.current.filter((candidate) => !storedProfileIds.has(candidate.id) && candidate.id !== (shouldOverwrite ? sourceProfileId : undefined))
        const savedProfiles = profileRecordsToDomain(profileRecords.current, {}, [])
        const domainProfiles = profilesWithParsedTitles([...fixtureFallback, ...savedProfiles])
        allProfilesRef.current = domainProfiles
        setAllProfiles(domainProfiles)
        setFavoriteProfileSlots(resolveFavoriteProfileSlots(domainProfiles, favoriteAssignments.current))
        showSettingFeedback({ status: 'saved', message: shouldOverwrite ? t('brew.data.feedback.profileUpdated', { name: profile.title }) : t('brew.data.feedback.profileSavedAsNew', { name: profile.title }) })
        return savedRecord
      }
      const savedRecord = shouldOverwrite && sourceProfileId
        ? await updateProfile(sourceProfileId, authoredProfile, metadata)
        : await createProfile(authoredProfile, sourceProfileId, metadata)
      assertVerifiedProfileRecord(authoredProfile, metadata, expectedParentId, savedRecord)
      if (!savedRecord.id) throw new ProfileSaveVerificationError(t('brew.data.error.missingSavedProfileId'))
      const verifiedRecord = await getProfile(savedRecord.id)
      assertMatchingProfileReadback(savedRecord, verifiedRecord)
      assertVerifiedProfileRecord(authoredProfile, metadata, expectedParentId, verifiedRecord)
      await rememberUpdatedReferences(verifiedRecord)
      const records = shouldOverwrite && sourceProfileId
        ? [...profileRecords.current.filter((candidate) => candidate.id !== sourceProfileId && candidate.id !== verifiedRecord.id), verifiedRecord]
        : [...profileRecords.current.filter((candidate) => candidate.id !== verifiedRecord.id), verifiedRecord]
      profileRecords.current = records
      const domainProfiles = profileRecordsToDomain(records, {}, allProfilesRef.current)
      allProfilesRef.current = domainProfiles
      setAllProfiles(domainProfiles)
      setFavoriteProfileSlots(resolveFavoriteProfileSlots(domainProfiles, favoriteAssignments.current))
      const activeRuntimeProfile = latestModel.current.profiles.find((candidate) => candidate.id === latestModel.current.activeProfileId)
      const carouselSource = activeRuntimeProfile && !domainProfiles.some((candidate) => candidate.id === activeRuntimeProfile.id)
        ? [...domainProfiles, activeRuntimeProfile]
        : domainProfiles
      if (shouldOverwrite && sourceProfileId && latestModel.current.activeProfileId === sourceProfileId && verifiedRecord.id !== sourceProfileId) {
        retainedAdHocProfileId.current = sourceProfileId
      }
      const savedDomainProfile = domainProfiles.find((candidate) => candidate.id === verifiedRecord.id)
      if (savedDomainProfile) {
        try {
          if (!await applySavedActiveProfile(verifiedRecord, savedDomainProfile, sourceProfileId, shouldOverwrite, records)) {
            setModel((current) => ({
              ...current,
              profiles: carouselProfiles(carouselSource, favoriteAssignments.current, current.activeProfileId),
            }))
          }
        } catch {
          setModel((current) => ({
            ...current,
            profiles: carouselProfiles(carouselSource, favoriteAssignments.current, current.activeProfileId),
          }))
          showSettingFeedback({ status: 'error', message: t('brew.data.feedback.profileSavedNotApplied', { name: profile.title }) })
          return verifiedRecord
        }
      } else {
        setModel((current) => ({
          ...current,
          profiles: carouselProfiles(carouselSource, favoriteAssignments.current, current.activeProfileId),
        }))
      }
      showSettingFeedback({ status: 'saved', message: shouldOverwrite ? t('brew.data.feedback.profileUpdated', { name: profile.title }) : t('brew.data.feedback.profileSavedAsNew', { name: profile.title }) })
      return verifiedRecord
    } catch (error) {
      const message = error instanceof ProfileSaveVerificationError || error instanceof DecaidApiError
        ? error.message
        : error instanceof Error && error.message
          ? error.message
          : t('brew.data.feedback.saveFailed', { name: profile.title })
      showSettingFeedback({ status: 'error', message })
      throw new Error(message)
    }
  }

  const deleteSavedProfile = async (profileId: string) => {
    if (profileDeletionInFlight.current) throw new Error(t('brew.data.error.profileDeletionInProgress'))
    const record = profileRecords.current.find(candidate => candidate.id === profileId)
    const busy = () => Boolean(liveShotSession.current || demoBrewSession.current || utilityOperationSession.current || pendingCleaningSequence.current)
    assertProfileDeletionAllowed(record, latestModel.current.activeProfileId, busy())
    if (connection !== 'connected' && connection !== 'fixture') throw new Error(t('brew.data.error.connectBeforeDelete'))
    profileDeletionInFlight.current = true
    try {
      if (connection === 'connected') {
        await deleteVerifiedUserProfile(profileId, { read: getProfile, workflow: getWorkflow, remove: deleteProfile, activeId: () => latestModel.current.activeProfileId, busy })
      }
      // Do not fall back to the deleted entry if this was the last library item.
      profileRecords.current = profileRecords.current.map(candidate => candidate.id === profileId ? { ...candidate, visibility: 'deleted' } : candidate)
      const remaining = allProfilesRef.current.filter(candidate => candidate.id !== profileId)
      let assignments = favoritesWithoutProfile(favoriteAssignments.current ?? favoriteAssignmentsForSlots(resolveFavoriteProfileSlots(allProfilesRef.current, null)), profileId)
      allProfilesRef.current = remaining
      setAllProfiles(remaining)
      let cleanupFailed = false
      try {
        if (connection === 'connected') {
          // Read fresh assignments so another client's unrelated favorites survive.
          const latest = await getFavoriteAssignments().catch(error => { if (error instanceof DecaidApiError && error.status === 404) return null; throw error })
          assignments = favoritesWithoutProfile(latest ?? assignments, profileId)
          await setSharedSetting('favorite-profiles', assignments)
          const remembered = await getSharedSetting<unknown>(LAST_SELECTED_PROFILE_SHARED_KEY).catch(error => { if (error instanceof DecaidApiError && error.status === 404) return null; throw error })
          if (remembered === profileId) await setSharedSetting(LAST_SELECTED_PROFILE_SHARED_KEY, null)
        } else {
          window.localStorage.setItem(localFavoriteStorageKey, JSON.stringify(resolveFavoriteProfileSlots(remaining, assignments)))
        }
      } catch { cleanupFailed = true }
      favoriteAssignments.current = assignments
      if (retainedAdHocProfileId.current === profileId) retainedAdHocProfileId.current = null
      if (storedLastSelectedProfileId() === profileId) {
        try { window.localStorage.removeItem(LAST_SELECTED_PROFILE_LOCAL_KEY) } catch { /* A stale ID is ignored when resolving available profiles. */ }
      }
      setFavoriteProfileSlots(resolveFavoriteProfileSlots(remaining, assignments))
      setModel(current => ({ ...current, profiles: carouselProfiles(remaining, assignments, current.activeProfileId, retainedAdHocProfileId.current) }))
      showSettingFeedback({ status: cleanupFailed ? 'error' : 'saved', message: cleanupFailed
        ? t('brew.data.feedback.profileDeletedCleanupFailed')
        : t('brew.data.feedback.profileDeleted') })
    } finally { profileDeletionInFlight.current = false }
  }

  const profileCanBeDeleted = (profileId: string) => canDeleteProfile(profileRecords.current.find(record => record.id === profileId))

  const selectProfile = async (profileId: string) => {
    if (liveShotSession.current) return false
    if (profileDeletionInFlight.current) return false
    const profile = allProfiles.find((candidate) => candidate.id === profileId)
    if (!profile) {
      showSettingFeedback({ status: 'error', message: t('brew.data.error.profileUnavailable') })
      return false
    }
    const favoriteSlots = resolveFavoriteProfileSlots(allProfiles, favoriteAssignments.current)
    const isFavorite = favoriteSlots.includes(profileId)
    if (latestModel.current.activeProfileId === profileId) {
      if (!isFavorite) retainedAdHocProfileId.current = profileId
      storeLastSelectedProfileIdLocally(profileId)
      if (connection === 'connected') {
        try {
          const workflow = await getWorkflow()
          setModel((current) => applyWorkflow(current, workflow, profileRecords.current, favoriteAssignments.current, retainedAdHocProfileId.current))
        } catch {
          showSettingFeedback({ status: 'error', message: t('brew.data.feedback.profileSyncFailed', { name: profile.name }) })
          return false
        }
        await setSharedSetting(LAST_SELECTED_PROFILE_SHARED_KEY, profileId).catch(() => undefined)
      }
      return true
    }
    if (connection === 'fixture') {
      if (!isFavorite) retainedAdHocProfileId.current = profileId
      storeLastSelectedProfileIdLocally(profileId)
      setModel((current) => ({
        ...current,
        profiles: carouselProfiles(allProfiles, favoriteAssignments.current, profileId, retainedAdHocProfileId.current),
        activeProfileId: profileId,
      }))
      return true
    }
    if (connection !== 'connected') {
      showSettingFeedback({ status: 'error', message: t('brew.data.error.connectBeforeSelect') })
      return false
    }
    const record = profileRecords.current.find((candidate) => candidate.id === profileId)
    if (!record?.profile?.steps?.length) {
      showSettingFeedback({ status: 'error', message: t('brew.data.error.profileCannotApply') })
      return false
    }
    try {
      const workflow = await updateWorkflow(workflowValuesForProfile(record, profile).patch)
      if (!isFavorite) retainedAdHocProfileId.current = profileId
      setModel((current) => applyWorkflow(current, workflow, profileRecords.current, favoriteAssignments.current, retainedAdHocProfileId.current))
      storeLastSelectedProfileIdLocally(profileId)
      await setSharedSetting(LAST_SELECTED_PROFILE_SHARED_KEY, profileId).catch(() => undefined)
      return true
    } catch {
      showSettingFeedback({ status: 'error', message: t('brew.data.feedback.profileSelectFailed', { name: profile.name }) })
      return false
    }
  }

  const setFavoriteProfileSlot = async (profileId: string, slot: number) => {
    if (profileDeletionInFlight.current) return false
    const profile = allProfiles.find((candidate) => candidate.id === profileId)
    if (!profile || slot < 0 || slot > 4) {
      showSettingFeedback({ status: 'error', message: t('brew.data.error.favoriteSlotUnavailable') })
      return false
    }
    if (connection !== 'connected' && connection !== 'fixture') {
      showSettingFeedback({ status: 'error', message: t('brew.data.error.connectBeforeFavorites') })
      return false
    }
    const currentSlots = resolveFavoriteProfileSlots(allProfiles, favoriteAssignments.current)
    const existingSlot = currentSlots.indexOf(profileId)
    if (existingSlot === slot) return true
    const nextSlots = [...currentSlots]
    if (existingSlot >= 0) [nextSlots[existingSlot], nextSlots[slot]] = [nextSlots[slot], nextSlots[existingSlot]]
    else nextSlots[slot] = profileId
    const assignments = favoriteAssignmentsForSlots(nextSlots)
    try {
      if (connection === 'connected') await setSharedSetting('favorite-profiles', assignments)
      else window.localStorage.setItem(localFavoriteStorageKey, JSON.stringify(nextSlots))
      favoriteAssignments.current = assignments
      if (retainedAdHocProfileId.current && nextSlots.includes(retainedAdHocProfileId.current)) retainedAdHocProfileId.current = null
      const activeProfileId = latestModel.current.activeProfileId
      if (activeProfileId && !nextSlots.includes(activeProfileId)) retainedAdHocProfileId.current = activeProfileId
      setFavoriteProfileSlots(nextSlots)
      setModel((current) => ({
        ...current,
        profiles: carouselProfiles(allProfiles, assignments, current.activeProfileId, retainedAdHocProfileId.current),
      }))
      return true
    } catch {
      showSettingFeedback({ status: 'error', message: t('brew.data.error.favoritesSaveFailed') })
      return false
    }
  }

  const removeFavoriteProfile = async (profileId: string) => {
    if (profileDeletionInFlight.current) return false
    if (connection !== 'connected' && connection !== 'fixture') {
      showSettingFeedback({ status: 'error', message: t('brew.data.error.connectBeforeFavorites') })
      return false
    }
    const currentSlots = resolveFavoriteProfileSlots(allProfiles, favoriteAssignments.current)
    const slot = currentSlots.indexOf(profileId)
    if (slot < 0) return true
    const nextSlots = [...currentSlots]
    nextSlots[slot] = null
    const assignments = favoriteAssignmentsForSlots(nextSlots)
    try {
      if (connection === 'connected') await setSharedSetting('favorite-profiles', assignments)
      else window.localStorage.setItem(localFavoriteStorageKey, JSON.stringify(nextSlots))
      favoriteAssignments.current = assignments
      if (latestModel.current.activeProfileId === profileId) retainedAdHocProfileId.current = profileId
      setFavoriteProfileSlots(nextSlots)
      setModel((current) => ({
        ...current,
        profiles: carouselProfiles(allProfiles, assignments, current.activeProfileId, retainedAdHocProfileId.current),
      }))
      return true
    } catch {
      showSettingFeedback({ status: 'error', message: t('brew.data.error.favoritesSaveFailed') })
      return false
    }
  }

  const loadHistoryShot = async (shotId: string) => {
    const cached = shotHistoryCache.current.get(shotId)
    if (cached) return cached
    if (connection !== 'connected') return null
    const shot = shotToDomain(await getShot(shotId))
    if (shot.id) shotHistoryCache.current.set(shot.id, shot)
    setShotHistory((current) => current.map((candidate) => candidate.id === shotId ? shot : candidate))
    return shot
  }

  const settingsDisabled = connection !== 'connected' || settingFeedback?.status === 'saving'
  const demoPullEnabled = demoPullIsEnabled(connection, mockDe1Connected)
  const dismissLiveBrew = () => setLiveBrew((current) => current.active ? current : { ...current, visible: false })
  const favoriteProfileIds = favoriteProfileSlots.filter((id): id is string => Boolean(id))

  return { model, allProfiles, favoriteProfileIds, favoriteProfileSlots, liveBrew, utilityOperation, previousShotStatus, shotHistory, loadHistoryShot, heatingSeconds, connection, machineConnection, demoPullEnabled, scale, availableScales, scaleConnectPendingId, scaleTarePending, scaleTareDisabled, brewStopPending, brewSkipPending, cleaningStartPending, cleaningPreparedProfileId, sleepPending, sleepScreenActive, machineActionError, settingFeedback: settingFeedbackVisible ? settingFeedback : null, settingsDisabled, toggleSleep, wakeMachine, stopEspresso, skipBrewStage, startDemoBrew, prepareCleaningSequence, cancelCleaningSequence, dismissLiveBrew, searchForScale, connectToScale, dismissScalePicker, tareConnectedScale: () => requestScaleTare(false), updateMachineSetting, updateProfileSetting, profileRecordForEditing, saveProfileDraft, selectProfile, setFavoriteProfileSlot, removeFavoriteProfile, profileCanBeDeleted, deleteSavedProfile }
}

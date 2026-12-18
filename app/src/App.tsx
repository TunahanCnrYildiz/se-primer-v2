import { useState, useTransition, useRef, useEffect } from 'react';
import { Screen, Level, Role, Goal, Choice, GameChoices, ChatMessage, DecisionMeasurement, OnboardingMeasurement } from './types';
import { scenarioData } from './data/scenario';
import { calculateClock, calculateTotalElapsedMinutes, getDecisionMinutes, BASE_START_MINUTES, formatTime } from './utils/time';
import { OnboardingScreen } from './components/OnboardingScreen';
import { SceneScreen } from './components/SceneScreen';
import { ExplanationSheet } from './components/ExplanationSheet';
import { TutorSheet } from './components/TutorSheet';
import { EndingScreen } from './components/EndingScreen';
import { ModelTestPanel } from './components/ModelTestPanel';
import { askTutor } from './services/tutor';
import { loadModel, predictP, getDecisionThreshold } from './services/model';

function computeFeatures(
  sahneIndex: number,
  currentLevel: Level,
  currentRole: Role,
  currentGoal: Goal,
  onboarding: OnboardingMeasurement,
  gameChoices: GameChoices,
  decRecords: Record<string, DecisionMeasurement>
): Record<string, number> {
  const sahne_no = sahneIndex + 1;
  const seviye = currentLevel === 'beginner' ? 0 : currentLevel === 'intermediate' ? 1 : 2;
  const hedef_eslesir =
    (currentGoal === 'architecture' && sahne_no === 1) ||
    (currentGoal === 'testing' && sahne_no === 2) ||
    (currentGoal === 'privacy' && sahne_no === 3)
      ? 1
      : 0;
  const tekrar_oyun = onboarding.oyun_no > 1 ? 1 : 0;
  const giris_sn = Number(onboarding.giris_sn.toFixed(1));
  const giris_degisiklik = onboarding.giris_degisiklik;

  let onceki_b_sayisi = 0;
  if (sahneIndex >= 1 && gameChoices.k1 === 'B') onceki_b_sayisi++;
  if (sahneIndex >= 2 && gameChoices.k2 === 'B') onceki_b_sayisi++;

  let onceki_karar_suresi_sn = 0;
  let onceki_ipucu_acti = 0;
  let onceki_tutor_mesaj = 0;
  let onceki_aciklama_sn = 0;

  if (sahneIndex === 1) {
    const prevRec = decRecords['k1'];
    if (prevRec) {
      onceki_karar_suresi_sn = Number(prevRec.karar_suresi_sn.toFixed(1));
      onceki_ipucu_acti = prevRec.ipucu_acti;
      onceki_tutor_mesaj = prevRec.tutor_mesaj;
      onceki_aciklama_sn = Number(prevRec.aciklama_sn.toFixed(1));
    }
  } else if (sahneIndex === 2) {
    const prevRec = decRecords['k2'];
    if (prevRec) {
      onceki_karar_suresi_sn = Number(prevRec.karar_suresi_sn.toFixed(1));
      onceki_ipucu_acti = prevRec.ipucu_acti;
      onceki_tutor_mesaj = prevRec.tutor_mesaj;
      onceki_aciklama_sn = Number(prevRec.aciklama_sn.toFixed(1));
    }
  }

  return {
    seviye,
    sahne_no,
    hedef_eslesir,
    tekrar_oyun,
    giris_sn,
    giris_degisiklik,
    onceki_b_sayisi,
    onceki_karar_suresi_sn,
    onceki_ipucu_acti,
    onceki_tutor_mesaj,
    onceki_aciklama_sn,
  };
}

async function getPredictionForDecision(
  features: Record<string, number>,
  isDataCollectionMode: boolean
): Promise<{ p: number | null; mudahale: boolean }> {
  try {
    const pPromise = predictP(features);
    const timeoutPromise = new Promise<null>((resolve) =>
      setTimeout(() => resolve(null), 1500)
    );
    const p = await Promise.race([pPromise, timeoutPromise]);
    const threshold = getDecisionThreshold();
    const mudahale = p !== null && p >= threshold && !isDataCollectionMode;
    return { p, mudahale };
  } catch (error) {
    console.warn('Prediction error:', error);
    return { p: null, mudahale: false };
  }
}

export default function App() {
  const [, startTransition] = useTransition();

  // Model Test Mode: ON only if URL has model-test=1 at startup
  const [isModelTest] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return new URLSearchParams(window.location.search).get('model-test') === '1';
  });

  // Start model loading once when app mounts
  useEffect(() => {
    loadModel();
  }, []);

  // Data Collection Mode: ON only if URL has ?veri=1 at startup
  const [isDataMode] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return new URLSearchParams(window.location.search).get('veri') === '1';
  });

  // Session id: random 8-char hex/uuid slice per game start (kept only in state)
  const [sessionId, setSessionId] = useState<string>('');

  // Onboarding measurements for data collection mode
  const [gamesStartedCount, setGamesStartedCount] = useState<number>(0);
  const onboardingShownTimeRef = useRef<number>(performance.now());
  const [girisDegisiklikCount, setGirisDegisiklikCount] = useState<number>(0);
  const [currentOnboardingData, setCurrentOnboardingData] = useState<OnboardingMeasurement | null>(null);

  // Model prediction state for current decision screen
  const [currentPrediction, setCurrentPrediction] = useState<{
    p: number | null;
    mudahale: boolean;
  }>({ p: null, mudahale: false });

  // Decision measurements for data collection mode
  const [decisionRecords, setDecisionRecords] = useState<Record<string, DecisionMeasurement>>({});
  const [tutorRequestCounts, setTutorRequestCounts] = useState<Record<string, number>>({
    k1: 0,
    k2: 0,
    k3: 0,
  });
  const [currentDecisionMeta, setCurrentDecisionMeta] = useState<{
    decisionDurationSec: number;
    hintOpened: 0 | 1;
  } | null>(null);
  const explanationStartTimeRef = useRef<number>(0);

  // Navigation State
  const [screen, setScreen] = useState<Screen>('onboarding');

  // Player Profile State (retained across replay)
  const [level, setLevel] = useState<Level | null>(null);
  const [role, setRole] = useState<Role | null>(null);
  const [goal, setGoal] = useState<Goal | null>(null);

  // Handlers for profile selection with change counting
  const handleSelectLevel = (newLevel: Level) => {
    if (level !== null && newLevel !== level) {
      setGirisDegisiklikCount((prev) => prev + 1);
    }
    setLevel(newLevel);
  };

  const handleSelectRole = (newRole: Role) => {
    if (role !== null && newRole !== role) {
      setGirisDegisiklikCount((prev) => prev + 1);
    }
    setRole(newRole);
  };

  const handleSelectGoal = (newGoal: Goal) => {
    if (goal !== null && newGoal !== goal) {
      setGirisDegisiklikCount((prev) => prev + 1);
    }
    setGoal(newGoal);
  };

  // Gameplay State
  const [decisionIndex, setDecisionIndex] = useState<number>(0);
  const [choices, setChoices] = useState<GameChoices>({});
  const [violation, setViolation] = useState<boolean>(false);

  // Explanation sheet state
  const [isExplanationOpen, setIsExplanationOpen] = useState<boolean>(false);
  const [currentChoice, setCurrentChoice] = useState<Choice | null>(null);
  const [timedOut, setTimedOut] = useState<boolean>(false);

  // AI Tutor state
  const [isTutorOpen, setIsTutorOpen] = useState<boolean>(false);
  const [tutorMessages, setTutorMessages] = useState<ChatMessage[]>([]);
  const [hintCounters, setHintCounters] = useState<Record<string, number>>({
    k1: 0,
    k2: 0,
    k3: 0,
  });
  const [isTutorLoading, setIsTutorLoading] = useState<boolean>(false);

  const currentDecision = scenarioData.decisions[decisionIndex];

  // Current clock before this decision was finalized
  const currentSceneClock = calculateClock(choices);

  // Clock including current decision (used inside explanation sheet)
  const previewChoices: GameChoices = {
    ...choices,
    ...(currentDecision.id === 'k1' ? { k1: currentChoice || 'A' } : {}),
    ...(currentDecision.id === 'k2' ? { k2: currentChoice || 'A' } : {}),
    ...(currentDecision.id === 'k3' ? { k3: currentChoice || 'A' } : {}),
  };
  const explanationClock = calculateClock(previewChoices);
  const explanationElapsed = calculateTotalElapsedMinutes(previewChoices);

  // Start game from Onboarding
  const handleStartGame = async () => {
    if (!level || !role || !goal) return;

    // Record onboarding measurements
    const nextOyunNo = gamesStartedCount + 1;
    setGamesStartedCount(nextOyunNo);

    const girisDurationSec = (performance.now() - onboardingShownTimeRef.current) / 1000;
    const fixedGirisSn = Number(girisDurationSec.toFixed(1));
    const fixedGirisDegisiklik = girisDegisiklikCount;

    const onboardingData: OnboardingMeasurement = {
      oyun_no: nextOyunNo,
      giris_sn: fixedGirisSn,
      giris_degisiklik: fixedGirisDegisiklik,
    };
    setCurrentOnboardingData(onboardingData);

    // Generate a fresh session ID for this game
    const newSessionId = typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).substring(2, 10);
    setSessionId(newSessionId);
    setDecisionRecords({});
    setTutorRequestCounts({ k1: 0, k2: 0, k3: 0 });
    setCurrentDecisionMeta(null);

    setChoices({});
    setViolation(false);
    setDecisionIndex(0);
    setCurrentChoice(null);
    setTimedOut(false);
    setIsExplanationOpen(false);
    setIsTutorOpen(false);
    setTutorMessages([]);
    setHintCounters({ k1: 0, k2: 0, k3: 0 });

    // Compute K1 features & run prediction
    const k1Features = computeFeatures(0, level, role, goal, onboardingData, {}, {});
    const pred = await getPredictionForDecision(k1Features, isDataMode);
    setCurrentPrediction(pred);

    // THEN show the decision screen
    startTransition(() => {
      setScreen('scene');
    });
  };

  // Called when player selects option A or B (or 60s timeout fires option B)
  const handleSelectChoice = (
    choice: Choice,
    isTimeout: boolean,
    measurements?: { decisionDurationSec: number; hintOpened: 0 | 1 }
  ) => {
    setCurrentChoice(choice);
    setTimedOut(isTimeout);

    if (measurements) {
      setCurrentDecisionMeta(measurements);
    } else {
      setCurrentDecisionMeta({
        decisionDurationSec: 0,
        hintOpened: level === 'beginner' ? 1 : 0,
      });
    }

    // Record choice
    const updatedChoices: GameChoices = {
      ...choices,
      [currentDecision.id]: choice,
    };
    setChoices(updatedChoices);

    if (currentDecision.id === 'k3' && choice === 'B') {
      setViolation(true);
    }

    explanationStartTimeRef.current = performance.now();
    setIsExplanationOpen(true);
  };

  // Called when player clicks "Devam →" in ExplanationSheet
  const handleContinueFromExplanation = async () => {
    const explanationDurationSec = (performance.now() - explanationStartTimeRef.current) / 1000;

    const record: DecisionMeasurement = {
      karar_suresi_sn: currentDecisionMeta ? Number(currentDecisionMeta.decisionDurationSec.toFixed(1)) : 0,
      ipucu_acti: currentDecisionMeta ? currentDecisionMeta.hintOpened : (level === 'beginner' ? 1 : 0),
      tutor_mesaj: tutorRequestCounts[currentDecision.id] || 0,
      secim: currentChoice || 'A',
      sure_doldu: timedOut ? 1 : 0,
      aciklama_sn: Number(explanationDurationSec.toFixed(1)),
    };

    const updatedDecisionRecords = {
      ...decisionRecords,
      [currentDecision.id]: record,
    };

    setDecisionRecords(updatedDecisionRecords);

    setIsExplanationOpen(false);
    setCurrentChoice(null);
    setTimedOut(false);
    setCurrentDecisionMeta(null);

    if (decisionIndex < scenarioData.decisions.length - 1) {
      const nextIndex = decisionIndex + 1;

      // Compute features for next decision & run prediction
      if (level && role && goal && currentOnboardingData) {
        const nextFeatures = computeFeatures(
          nextIndex,
          level,
          role,
          goal,
          currentOnboardingData,
          choices,
          updatedDecisionRecords
        );
        const pred = await getPredictionForDecision(nextFeatures, isDataMode);
        setCurrentPrediction(pred);
      }

      // Advance to next decision
      setDecisionIndex(nextIndex);
    } else {
      // Finished all 3 decisions, advance to ending screen
      startTransition(() => {
        setScreen('ending');
      });
    }
  };

  // Tutor handlers
  const handleRequestTutorHint = async () => {
    if (isTutorLoading || !level || !role) return;

    // Track tutor request count for current decision
    setTutorRequestCounts((prev) => ({
      ...prev,
      [currentDecision.id]: (prev[currentDecision.id] || 0) + 1,
    }));

    setIsTutorLoading(true);
    const currentCounter = hintCounters[currentDecision.id] || 0;

    const result = await askTutor({
      decision: currentDecision,
      decisionId: currentDecision.id,
      k1Choice: choices.k1 ?? null,
      level,
      role,
      isHintRequest: true,
      hintIndex: currentCounter,
    });

    setHintCounters((prev) => ({
      ...prev,
      [currentDecision.id]: currentCounter + 1,
    }));
    setIsTutorLoading(false);

    const nowMinutes = BASE_START_MINUTES + calculateTotalElapsedMinutes(choices);
    const timeFormatted = formatTime(nowMinutes);

    setTutorMessages((prev) => [
      ...prev,
      {
        id: `tutor-${Date.now()}`,
        sender: 'tutor',
        text: result.text,
        time: timeFormatted,
      },
    ]);
  };

  const handleSendTutorMessage = async (userText: string) => {
    if (isTutorLoading || !level || !role) return;

    // Track tutor request count for current decision
    setTutorRequestCounts((prev) => ({
      ...prev,
      [currentDecision.id]: (prev[currentDecision.id] || 0) + 1,
    }));

    const nowMinutes = BASE_START_MINUTES + calculateTotalElapsedMinutes(choices);
    const timeFormatted = formatTime(nowMinutes);

    // Append user message immediately
    setTutorMessages((prev) => [
      ...prev,
      {
        id: `user-${Date.now()}`,
        sender: 'user',
        text: userText,
        time: timeFormatted,
      },
    ]);

    setIsTutorLoading(true);
    const currentCounter = hintCounters[currentDecision.id] || 0;

    const result = await askTutor({
      decision: currentDecision,
      decisionId: currentDecision.id,
      k1Choice: choices.k1 ?? null,
      level,
      role,
      userQuestion: userText,
      isHintRequest: false,
      hintIndex: currentCounter,
    });

    if (result.isFallback) {
      setHintCounters((prev) => ({
        ...prev,
        [currentDecision.id]: currentCounter + 1,
      }));
    }

    setIsTutorLoading(false);

    setTutorMessages((prev) => [
      ...prev,
      {
        id: `tutor-${Date.now()}`,
        sender: 'tutor',
        text: result.text,
        time: timeFormatted,
      },
    ]);
  };

  // Replay handler (KÖ-6):
  // Resets choices, clock and violation, but keeps level, role and goal pre-selected!
  const handleReplay = () => {
    setChoices({});
    setViolation(false);
    setDecisionIndex(0);
    setCurrentChoice(null);
    setTimedOut(false);
    setIsExplanationOpen(false);
    setIsTutorOpen(false);
    setTutorMessages([]);
    setHintCounters({ k1: 0, k2: 0, k3: 0 });
    setDecisionRecords({});
    setTutorRequestCounts({ k1: 0, k2: 0, k3: 0 });
    setCurrentDecisionMeta(null);

    // Reset onboarding measurements for next game
    onboardingShownTimeRef.current = performance.now();
    setGirisDegisiklikCount(0);
    setCurrentPrediction({ p: null, mudahale: false });

    startTransition(() => {
      setScreen('onboarding');
    });
  };

  // CSV download handler for data collection mode
  const handleDownloadCsv = () => {
    if (!level || !role || !goal) return;

    const header = 'surum,oturum,sahne_no,seviye,rol,hedef,karar_suresi_sn,ipucu_acti,tutor_mesaj,secim,sure_doldu,aciklama_sn,oyun_no,giris_sn,giris_degisiklik,kaynak';
    const levelNum = level === 'beginner' ? 0 : level === 'intermediate' ? 1 : 2;

    const oyunNo = currentOnboardingData?.oyun_no ?? 1;
    const girisSn = (currentOnboardingData?.giris_sn ?? 0).toFixed(1);
    const girisDegisiklik = currentOnboardingData?.giris_degisiklik ?? 0;

    const decisionIds: Array<'k1' | 'k2' | 'k3'> = ['k1', 'k2', 'k3'];
    const rows = decisionIds.map((id, index) => {
      const sahneNo = index + 1;
      const rec = decisionRecords[id] || {
        karar_suresi_sn: 0,
        ipucu_acti: 0,
        tutor_mesaj: 0,
        secim: 'A',
        sure_doldu: 0,
        aciklama_sn: 0,
      };
      const kararSuresi = rec.karar_suresi_sn.toFixed(1);
      const aciklamaSn = rec.aciklama_sn.toFixed(1);

      return `2.1-veri,${sessionId},${sahneNo},${levelNum},${role},${goal},${kararSuresi},${rec.ipucu_acti},${rec.tutor_mesaj},${rec.secim},${rec.sure_doldu},${aciklamaSn},${oyunNo},${girisSn},${girisDegisiklik},gercek`;
    });

    const csvContent = [header, ...rows].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `primer-${sessionId}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const finalClock = calculateClock(choices);
  const finalMttr = calculateTotalElapsedMinutes(choices);

  if (isModelTest) {
    return <ModelTestPanel />;
  }

  return (
    <main className="min-h-screen w-full bg-[#F7F4EE] flex justify-center text-[#14213D] selection:bg-[#F0A35A]/30">
      <div className="w-full max-w-[480px] min-h-screen bg-[#F7F4EE] relative flex flex-col">
        {screen === 'onboarding' && (
          <OnboardingScreen
            level={level}
            role={role}
            goal={goal}
            isDataMode={isDataMode}
            onSelectLevel={handleSelectLevel}
            onSelectRole={handleSelectRole}
            onSelectGoal={handleSelectGoal}
            onStart={handleStartGame}
          />
        )}

        {screen === 'scene' && level && role && goal && (
          <>
            <SceneScreen
              decisionIndex={decisionIndex}
              decision={currentDecision}
              k1Choice={choices.k1}
              profile={{ level, role, goal }}
              clock={currentSceneClock}
              modelP={currentPrediction.p}
              mudahale={currentPrediction.mudahale}
              onSelectChoice={handleSelectChoice}
              onOpenTutor={() => setIsTutorOpen(true)}
            />

            {/* Explanation Sheet (overlaying current scene) */}
            {currentChoice && (
              <ExplanationSheet
                isOpen={isExplanationOpen}
                decision={currentDecision}
                choice={currentChoice}
                k1Choice={choices.k1}
                userGoal={goal}
                timedOut={timedOut}
                clock={explanationClock}
                elapsedMinutes={explanationElapsed}
                onContinue={handleContinueFromExplanation}
              />
            )}

            {/* Tutor Sheet (overlaying current scene) */}
            <TutorSheet
              isOpen={isTutorOpen}
              clock={currentSceneClock}
              messages={tutorMessages}
              isLoading={isTutorLoading}
              onClose={() => setIsTutorOpen(false)}
              onRequestHint={handleRequestTutorHint}
              onSendMessage={handleSendTutorMessage}
            />
          </>
        )}

        {screen === 'ending' && goal && (
          <EndingScreen
            choices={choices}
            violation={violation}
            clock={finalClock}
            mttr={finalMttr}
            userGoal={goal}
            isDataMode={isDataMode}
            onDownloadData={handleDownloadCsv}
            onReplay={handleReplay}
          />
        )}
      </div>
    </main>
  );
}

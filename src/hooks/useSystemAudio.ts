import { useEffect, useState, useCallback, useRef } from "react";
import { useWindowResize, useGlobalShortcuts } from ".";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useApp } from "@/contexts";
import { fetchSTT, fetchAIResponse } from "@/lib/functions";
import {
  LOCAL_STT_EVENTS,
  LocalSttTurn,
  isLocalSttEnabled,
} from "@/lib/functions/local-stt.function";
import { shouldAsk, logGateDecision } from "@/lib/gate";
import {
  DEFAULT_QUICK_ACTIONS,
  DEFAULT_SYSTEM_PROMPT,
  STORAGE_KEYS,
} from "@/config";
import {
  safeLocalStorage,
  shouldUseClocksAPI,
  generateConversationTitle,
  saveConversation,
  CONVERSATION_SAVE_DEBOUNCE_MS,
  generateConversationId,
  generateMessageId,
} from "@/lib";
import { Message } from "@/types/completion";

// VAD Configuration interface matching Rust
export interface VadConfig {
  enabled: boolean;
  hop_size: number;
  sensitivity_rms: number;
  peak_threshold: number;
  silence_chunks: number;
  min_speech_chunks: number;
  pre_speech_chunks: number;
  noise_gate_threshold: number;
  max_recording_duration_secs: number;
}

// OPTIMIZED VAD defaults - matches backend exactly for perfect performance
const DEFAULT_VAD_CONFIG: VadConfig = {
  enabled: true,
  hop_size: 1024,
  sensitivity_rms: 0.012, // Much less sensitive - only real speech
  peak_threshold: 0.035, // Higher threshold - filters clicks/noise
  silence_chunks: 45, // ~1.0s of required silence
  min_speech_chunks: 7, // ~0.16s - captures short answers
  pre_speech_chunks: 12, // ~0.27s - enough to catch word start
  noise_gate_threshold: 0.003, // Stronger noise filtering
  max_recording_duration_secs: 180, // 3 minutes default
};

// Chat message interface (reusing from useCompletion)
interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  timestamp: number;
}

// Conversation interface (reusing from useCompletion)
export interface ChatConversation {
  id: string;
  title: string;
  messages: ChatMessage[];
  createdAt: number;
  updatedAt: number;
}

export type useSystemAudioType = ReturnType<typeof useSystemAudio>;

export function useSystemAudio() {
  const { resizeWindow } = useWindowResize();
  const globalShortcuts = useGlobalShortcuts();
  const [isPopoverOpen, setIsPopoverOpen] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isAIProcessing, setIsAIProcessing] = useState(false);
  const [lastTranscription, setLastTranscription] = useState<string>("");
  const [lastAIResponse, setLastAIResponse] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [setupRequired, setSetupRequired] = useState<boolean>(false);
  const [quickActions, setQuickActions] = useState<string[]>([]);
  const [isManagingQuickActions, setIsManagingQuickActions] =
    useState<boolean>(false);
  const [showQuickActions, setShowQuickActions] = useState<boolean>(true);
  const [vadConfig, setVadConfig] = useState<VadConfig>(DEFAULT_VAD_CONFIG);
  const [recordingProgress, setRecordingProgress] = useState<number>(0); // For continuous mode
  const [isContinuousMode, setIsContinuousMode] = useState<boolean>(false);
  const [isRecordingInContinuousMode, setIsRecordingInContinuousMode] =
    useState<boolean>(false);

  const [conversation, setConversation] = useState<ChatConversation>({
    id: "",
    title: "",
    messages: [],
    createdAt: 0,
    updatedAt: 0,
  });

  // Context management states
  const [useSystemPrompt, setUseSystemPrompt] = useState<boolean>(true);
  const [contextContent, setContextContent] = useState<string>("");

  const {
    selectedSttProvider,
    allSttProviders,
    selectedAIProvider,
    allAiProviders,
    systemPrompt,
    selectedAudioDevices,
  } = useApp();
  const abortControllerRef = useRef<AbortController | null>(null);
  const saveTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const isSavingRef = useRef<boolean>(false);
  const pendingSaveRef = useRef<ChatConversation | null>(null);
  const scrollAreaRef = useRef<HTMLDivElement>(null);

  // Load context settings and VAD config from localStorage on mount
  useEffect(() => {
    const savedContext = safeLocalStorage.getItem(
      STORAGE_KEYS.SYSTEM_AUDIO_CONTEXT
    );
    if (savedContext) {
      try {
        const parsed = JSON.parse(savedContext);
        setUseSystemPrompt(parsed.useSystemPrompt ?? true);
        setContextContent(parsed.contextContent ?? "");
      } catch (error) {
        console.error("Failed to load system audio context:", error);
      }
    }

    // Load VAD config
    const savedVadConfig = safeLocalStorage.getItem("vad_config");
    if (savedVadConfig) {
      try {
        const parsed = JSON.parse(savedVadConfig);
        setVadConfig(parsed);
      } catch (error) {
        console.error("Failed to load VAD config:", error);
      }
    }
  }, []);

  // Load quick actions from localStorage on mount
  useEffect(() => {
    const savedActions = safeLocalStorage.getItem(
      STORAGE_KEYS.SYSTEM_AUDIO_QUICK_ACTIONS
    );
    if (savedActions) {
      try {
        const parsed = JSON.parse(savedActions);
        setQuickActions(parsed);
      } catch (error) {
        console.error("Failed to load quick actions:", error);
        setQuickActions(DEFAULT_QUICK_ACTIONS);
      }
    } else {
      setQuickActions(DEFAULT_QUICK_ACTIONS);
    }
  }, []);

  // Handle continuous recording progress events AND error events
  useEffect(() => {
    // listen() resolves later; keep the promises so cleanup can always remove
    // the listeners, even when it runs before they finished registering.
    const listeners = [
      // Progress updates (every second)
      listen("recording-progress", (event) => {
        const seconds = event.payload as number;
        setRecordingProgress(seconds);
      }),

      // Recording started
      listen("continuous-recording-start", () => {
        setRecordingProgress(0);
        setIsRecordingInContinuousMode(true);
      }),

      // Recording stopped
      listen("continuous-recording-stopped", () => {
        setRecordingProgress(0);
        setIsRecordingInContinuousMode(false);
      }),

      // Audio encoding errors
      listen("audio-encoding-error", (event) => {
        const errorMsg = event.payload as string;
        console.error("Audio encoding error:", errorMsg);
        setError(`Failed to process audio: ${errorMsg}`);
        setIsProcessing(false);
        setIsAIProcessing(false);
        setIsRecordingInContinuousMode(false);
      }),

      // Speech discarded (too short). Expected, so no error is shown, but a
      // manual stop may be waiting on it.
      listen("speech-discarded", (event) => {
        console.log("Speech discarded:", event.payload);
        setIsProcessing(false);
      }),

      // Capture ended without a stop (device unplugged or changed). Without
      // this the UI keeps showing "listening" forever.
      listen<string>("capture-ended", (event) => {
        console.warn("System audio capture ended:", event.payload);
        setCapturing(false);
        setIsProcessing(false);
        setIsRecordingInContinuousMode(false);
        setRecordingProgress(0);
        setError(event.payload);
        setIsPopoverOpen(true);
      }),

      // On-device STT could not start; capture carries on through the STT
      // provider, and fetchSTT reports it if there is no provider either.
      listen<string>(LOCAL_STT_EVENTS.FALLBACK, (event) => {
        console.warn("On-device speech recognition unavailable:", event.payload);
      }),
    ];

    Promise.all(listeners).catch((err) => {
      console.error("Failed to setup continuous recording listeners:", err);
    });

    return () => {
      listeners.forEach((pending) =>
        pending.then((unlisten) => unlisten()).catch(() => {})
      );
    };
  }, []);

  // Latest values for the speech listeners below. The listeners are
  // registered once; reading through this ref keeps them current without
  // re-subscribing on every render (which leaked listeners and sent one
  // utterance to the AI several times).
  const speechContextRef = useRef({
    capturing,
    selectedSttProvider,
    allSttProviders,
    conversation,
    isContinuousMode,
    useSystemPrompt,
    systemPrompt,
    contextContent,
    processWithAI: null as
      | null
      | ((t: string, p: string, m: Message[]) => Promise<void>),
  });
  speechContextRef.current.capturing = capturing;
  speechContextRef.current.selectedSttProvider = selectedSttProvider;
  speechContextRef.current.allSttProviders = allSttProviders;
  speechContextRef.current.conversation = conversation;
  speechContextRef.current.isContinuousMode = isContinuousMode;
  speechContextRef.current.useSystemPrompt = useSystemPrompt;
  speechContextRef.current.systemPrompt = systemPrompt;
  speechContextRef.current.contextContent = contextContent;

  // Handle single speech detection event (both VAD and continuous modes)
  useEffect(() => {
    // Gate a transcript and, if it is a real request, send it to the AI.
    // Shared by the STT-provider path and on-device recognition.
    const respondToTranscript = async (transcription: string) => {
      const {
        isContinuousMode,
        useSystemPrompt,
        systemPrompt,
        contextContent,
        conversation,
        processWithAI,
      } = speechContextRef.current;
      if (!processWithAI) return;
      // Ask-gate (layer 1): drop backchannels before they cost an LLM
      // call. `isContinuousMode` is the MANUAL press-to-record mode
      // (vadConfig.enabled === false), so the hands-free auto-detect
      // mode is the one that needs the strict gate.
      const gateInput = {
        transcript: transcription,
        mode: isContinuousMode
          ? ("explicit" as const)
          : ("continuous" as const),
      };
      const gate = shouldAsk(gateInput);
      // Phase 2: every decision, asked or gated, goes in the log so
      // the distribution can be read before any threshold is tuned.
      logGateDecision(gate, gateInput);

      if (gate.ask) {
        setLastTranscription(transcription);
        setError("");

        const effectiveSystemPrompt = useSystemPrompt
          ? systemPrompt || DEFAULT_SYSTEM_PROMPT
          : contextContent || DEFAULT_SYSTEM_PROMPT;

        // Stored newest-first; the AI expects oldest-first.
        const previousMessages = [...conversation.messages]
          .sort((a, b) => a.timestamp - b.timestamp)
          .map((msg) => ({ role: msg.role, content: msg.content }));

        await processWithAI(
          transcription,
          effectiveSystemPrompt,
          previousMessages
        );
      } else if (gate.reason === "empty") {
        setError("Received empty transcription");
      } else {
        // Mirrors the `speech-discarded` listener above: expected
        // behaviour, so log it rather than raising an error, but show
        // what was heard so a wrongly-gated question is visible.
        console.log("Ask gated:", gate.reason, transcription);
        setLastTranscription(gate.status);
        setError("");
      }
    };

    const listeners = [
        listen("speech-detected", async (event) => {
          const { capturing, selectedSttProvider, allSttProviders } =
            speechContextRef.current;
          let timeoutId: ReturnType<typeof setTimeout> | undefined;
          try {
            if (!capturing) return;

            const base64Audio = event.payload as string;
            // Convert to blob
            const binaryString = atob(base64Audio);
            const bytes = new Uint8Array(binaryString.length);
            for (let i = 0; i < binaryString.length; i++) {
              bytes[i] = binaryString.charCodeAt(i);
            }
            const audioBlob = new Blob([bytes], { type: "audio/wav" });

            const useClocksAPI = await shouldUseClocksAPI();
            // fetchSTT transcribes on-device first when this is on.
            const useLocalStt = isLocalSttEnabled();
            if (!selectedSttProvider.provider && !useClocksAPI && !useLocalStt) {
              setError("No speech provider selected.");
              return;
            }

            const providerConfig = allSttProviders.find(
              (p) => p.id === selectedSttProvider.provider
            );

            if (!providerConfig && !useClocksAPI && !useLocalStt) {
              setError("Speech provider config not found.");
              return;
            }

            setIsProcessing(true);

            // Add timeout wrapper for STT request (30 seconds)
            const sttPromise = fetchSTT({
              provider: providerConfig,
              selectedProvider: selectedSttProvider,
              audio: audioBlob,
            });

            const timeoutPromise = new Promise<string>((_, reject) => {
              timeoutId = setTimeout(
                () => reject(new Error("Speech transcription timed out (30s)")),
                30000
              );
            });

            try {
              const transcription = await Promise.race([
                sttPromise,
                timeoutPromise,
              ]);

              await respondToTranscript(transcription);
            } catch (sttError: any) {
              console.error("STT Error:", sttError);
              setError(sttError.message || "Failed to transcribe audio");
              setIsPopoverOpen(true);
            }
          } catch (err) {
            setError("Failed to process speech");
          } finally {
            if (timeoutId) clearTimeout(timeoutId);
            setIsProcessing(false);
          }
        }),

        // On-device recognition: Rust already turned the audio into a
        // finished turn, so there is no STT request; go straight to the gate.
        listen<LocalSttTurn>(
          LOCAL_STT_EVENTS.TRANSCRIBED,
          async (event) => {
            if (!speechContextRef.current.capturing) return;
            const turn = event.payload;
            console.debug(
              `[local-stt] ${turn.end} p=${turn.probability ?? "-"} ` +
                `decision=${turn.decision_ms.toFixed(0)}ms`
            );
            try {
              await respondToTranscript(turn.text);
            } catch {
              setError("Failed to process speech");
            }
          }
        ),
    ];

    Promise.all(listeners).catch(() => {
      setError("Failed to setup speech listener");
    });

    // Cleanup always removes both listeners, even if they are still registering.
    return () => {
      listeners.forEach((pending) =>
        pending.then((unlisten) => unlisten()).catch(() => {})
      );
    };
  }, []);

  // Context management functions
  const saveContextSettings = useCallback(
    (usePrompt: boolean, content: string) => {
      try {
        const contextSettings = {
          useSystemPrompt: usePrompt,
          contextContent: content,
        };
        safeLocalStorage.setItem(
          STORAGE_KEYS.SYSTEM_AUDIO_CONTEXT,
          JSON.stringify(contextSettings)
        );
      } catch (error) {
        console.error("Failed to save context settings:", error);
      }
    },
    []
  );

  const updateUseSystemPrompt = useCallback(
    (value: boolean) => {
      setUseSystemPrompt(value);
      saveContextSettings(value, contextContent);
    },
    [contextContent, saveContextSettings]
  );

  const updateContextContent = useCallback(
    (content: string) => {
      setContextContent(content);
      saveContextSettings(useSystemPrompt, content);
    },
    [useSystemPrompt, saveContextSettings]
  );

  // Quick actions management
  const saveQuickActions = useCallback((actions: string[]) => {
    try {
      safeLocalStorage.setItem(
        STORAGE_KEYS.SYSTEM_AUDIO_QUICK_ACTIONS,
        JSON.stringify(actions)
      );
    } catch (error) {
      console.error("Failed to save quick actions:", error);
    }
  }, []);

  const addQuickAction = useCallback(
    (action: string) => {
      if (action && !quickActions.includes(action)) {
        const newActions = [...quickActions, action];
        setQuickActions(newActions);
        saveQuickActions(newActions);
      }
    },
    [quickActions, saveQuickActions]
  );

  const removeQuickAction = useCallback(
    (action: string) => {
      const newActions = quickActions.filter((a) => a !== action);
      setQuickActions(newActions);
      saveQuickActions(newActions);
    },
    [quickActions, saveQuickActions]
  );

  const handleQuickActionClick = async (action: string) => {
    setError("");

    const effectiveSystemPrompt = useSystemPrompt
      ? systemPrompt || DEFAULT_SYSTEM_PROMPT
      : contextContent || DEFAULT_SYSTEM_PROMPT;

    // Include the most recent transcription in conversation history if it exists
    let updatedMessages = [...conversation.messages];

    if (lastTranscription && lastTranscription.trim()) {
      const lastMessage = updatedMessages[updatedMessages.length - 1];
      // Only add if it's not already the last message
      if (!lastMessage || lastMessage.content !== lastTranscription) {
        const timestamp = Date.now();
        const userMessage = {
          id: generateMessageId("user", timestamp),
          role: "user" as const,
          content: lastTranscription,
          timestamp,
        };
        updatedMessages.push(userMessage);

        // Update conversation state with the latest transcription
        setConversation((prev) => ({
          ...prev,
          messages: [userMessage, ...prev.messages],
          updatedAt: timestamp,
          title: prev.title || generateConversationTitle(lastTranscription),
        }));
      }
    }

    // Stored newest-first; the AI expects oldest-first.
    const previousMessages = updatedMessages
      .sort((a, b) => a.timestamp - b.timestamp)
      .map((msg) => ({ role: msg.role, content: msg.content }));

    await processWithAI(action, effectiveSystemPrompt, previousMessages);
  };

  // Opening the device can take a moment with no feedback, so a second click
  // or key press would otherwise start a second capture and fail.
  const startingRecordingRef = useRef(false);

  // Start continuous recording manually
  const startContinuousRecording = useCallback(async () => {
    if (startingRecordingRef.current) return;
    startingRecordingRef.current = true;
    try {
      setRecordingProgress(0);
      setError("");

      const deviceId =
        selectedAudioDevices.output.id !== "default"
          ? selectedAudioDevices.output.id
          : null;
      const start = () =>
        invoke<string>("start_system_audio_capture", {
          vadConfig: vadConfig,
          deviceId: deviceId,
          localStt: { enabled: isLocalSttEnabled() },
        });

      try {
        await start();
      } catch (err) {
        // The button is only shown when no recording is in progress, so a
        // capture still holding the slot is a leftover (an earlier
        // recording or auto-detect session). Stop it and try once more.
        if (!String(err).includes("Capture already running")) throw err;
        console.warn("Stopping a leftover capture before recording");
        await invoke("stop_system_audio_capture");
        await start();
      }
    } catch (err) {
      console.error("Failed to start continuous recording:", err);
      setError(`Failed to start recording: ${err}`);
    } finally {
      startingRecordingRef.current = false;
    }
  }, [vadConfig, selectedAudioDevices.output.id]);

  // Ignore current recording (stop without transcription)
  const ignoreContinuousRecording = useCallback(async () => {
    try {
      if (!isContinuousMode || !isRecordingInContinuousMode) return;

      // Stop the capture without processing
      await invoke<string>("stop_system_audio_capture");

      // Reset states
      setRecordingProgress(0);
      setIsProcessing(false);
      setIsRecordingInContinuousMode(false);
    } catch (err) {
      console.error("Failed to ignore recording:", err);
      setError(`Failed to ignore recording: ${err}`);
    }
  }, [isContinuousMode, isRecordingInContinuousMode]);

  // AI Processing function
  const processWithAI = useCallback(
    async (
      transcription: string,
      prompt: string,
      previousMessages: Message[]
    ) => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }

      // A newer request replaces this one: it stops streaming, and its
      // results and loading state are ignored so the two cannot mix.
      const controller = new AbortController();
      abortControllerRef.current = controller;
      const isCurrent = () =>
        abortControllerRef.current === controller && !controller.signal.aborted;

      try {
        setIsAIProcessing(true);
        setLastAIResponse("");
        setError("");

        let fullResponse = "";

        const useClocksAPI = await shouldUseClocksAPI();
        if (!selectedAIProvider.provider && !useClocksAPI) {
          setError("No AI provider selected.");
          return;
        }

        const provider = allAiProviders.find(
          (p) => p.id === selectedAIProvider.provider
        );
        if (!provider && !useClocksAPI) {
          setError("AI provider config not found.");
          return;
        }

        try {
          for await (const chunk of fetchAIResponse({
            provider: useClocksAPI ? undefined : provider,
            selectedProvider: selectedAIProvider,
            systemPrompt: prompt,
            history: previousMessages,
            userMessage: transcription,
            imagesBase64: [],
            signal: controller.signal,
          })) {
            if (!isCurrent()) return;
            fullResponse += chunk;
            setLastAIResponse((prev) => prev + chunk);
          }
        } catch (aiError: any) {
          if (!isCurrent()) return;
          setError(aiError.message || "Failed to get AI response");
        }

        if (!isCurrent()) return;
        if (fullResponse) {
          const timestamp = Date.now();
          setConversation((prev) => ({
            ...prev,
            messages: [
              {
                id: generateMessageId("user", timestamp),
                role: "user" as const,
                content: transcription,
                timestamp,
              },
              {
                id: generateMessageId("assistant", timestamp + 1),
                role: "assistant" as const,
                content: fullResponse,
                timestamp: timestamp + 1,
              },
              ...prev.messages,
            ],
            updatedAt: timestamp,
            title: prev.title || generateConversationTitle(transcription),
          }));
        }
      } catch (err) {
        if (isCurrent()) setError("Failed to get AI response");
      } finally {
        // Only the latest request owns the loading state.
        if (abortControllerRef.current === controller) {
          setIsAIProcessing(false);
          abortControllerRef.current = null;
        }
        // No auto-restart - user manually controls when to start next recording
      }
    },
    [selectedAIProvider, allAiProviders, conversation.messages]
  );
  speechContextRef.current.processWithAI = processWithAI;

  const startCapture = useCallback(async () => {
    try {
      setError("");

      const hasAccess = await invoke<boolean>("check_system_audio_access");
      if (!hasAccess) {
        setSetupRequired(true);
        setIsPopoverOpen(true);
        return;
      }

      const isContinuous = !vadConfig.enabled;

      // Set up conversation
      const conversationId = generateConversationId("sysaudio");
      setConversation({
        id: conversationId,
        title: "",
        messages: [],
        createdAt: 0,
        updatedAt: 0,
      });

      setCapturing(true);
      setIsPopoverOpen(true);
      setIsContinuousMode(isContinuous);
      setRecordingProgress(0);

      // If continuous mode
      if (isContinuous) {
        setIsRecordingInContinuousMode(false);
        return;
      }

      // VAD mode: Start recording immediately
      // Stop any existing capture
      await invoke<string>("stop_system_audio_capture");

      const deviceId =
        selectedAudioDevices.output.id !== "default"
          ? selectedAudioDevices.output.id
          : null;

      // Start capture with VAD config. With on-device STT on, Rust runs
      // Silero VAD + Zipformer + Smart Turn and emits `speech-transcribed`.
      await invoke<string>("start_system_audio_capture", {
        vadConfig: vadConfig,
        deviceId: deviceId,
        localStt: { enabled: isLocalSttEnabled() },
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      setError(errorMessage);
      setIsPopoverOpen(true);
    }
  }, [vadConfig, selectedAudioDevices.output.id]);

  const stopCapture = useCallback(async () => {
    try {
      // Abort any ongoing AI requests
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }

      // Stop the audio capture
      await invoke<string>("stop_system_audio_capture");

      // Reset ALL states
      setCapturing(false);
      setIsProcessing(false);
      setIsAIProcessing(false);
      setIsContinuousMode(false);
      setIsRecordingInContinuousMode(false);
      setRecordingProgress(0);
      setLastTranscription("");
      setLastAIResponse("");
      setError("");
      setIsPopoverOpen(false);
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      setError(`Failed to stop capture: ${errorMessage}`);
      console.error("Stop capture error:", err);
    }
  }, []);

  // Manual stop for continuous recording
  const manualStopAndSend = useCallback(async () => {
    try {
      if (!isContinuousMode) {
        console.warn("Not in continuous mode");
        return;
      }

      // Show processing state immediately
      setIsProcessing(true);

      // Trigger manual stop event
      await invoke("manual_stop_continuous");
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      setError(`Failed to manually stop: ${errorMessage}`);
      setIsProcessing(false); // Clear processing state on error
      console.error("Manual stop error:", err);
    }
  }, [isContinuousMode]);

  const handleSetup = useCallback(async () => {
    try {
      const platform = navigator.platform.toLowerCase();

      if (platform.includes("mac") || platform.includes("win")) {
        await invoke("request_system_audio_access");
      }

      // Delay to give the user time to grant permissions in the system dialog.
      await new Promise((resolve) => setTimeout(resolve, 3000));

      const hasAccess = await invoke<boolean>("check_system_audio_access");
      if (hasAccess) {
        setSetupRequired(false);
        await startCapture();
      } else {
        setSetupRequired(true);
        setError("Permission not granted. Please try the manual steps.");
      }
    } catch (err) {
      setError("Failed to request access. Please try the manual steps below.");
      setSetupRequired(true);
    }
  }, [startCapture]);

  const hasAIResponse = !!lastAIResponse;
  useEffect(() => {
    const shouldOpenPopover =
      capturing ||
      setupRequired ||
      isAIProcessing ||
      hasAIResponse ||
      !!error;
    setIsPopoverOpen(shouldOpenPopover);
    resizeWindow(shouldOpenPopover);
    // Depends on whether there is a response, not its text: the text changes
    // on every streamed chunk, and each run resizes the native window.
  }, [
    capturing,
    setupRequired,
    isAIProcessing,
    hasAIResponse,
    error,
    resizeWindow,
  ]);

  useEffect(() => {
    globalShortcuts.registerSystemAudioCallback(async () => {
      if (capturing) {
        await stopCapture();
      } else {
        await startCapture();
      }
    });
  }, [startCapture, stopCapture]);

  useEffect(() => {
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      invoke("stop_system_audio_capture").catch(() => {});
    };
  }, []);

  // Debounced save to prevent race conditions and improve performance
  useEffect(() => {
    // Clear any pending save
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
    }

    // Only debounce if there are messages to save
    if (
      !conversation.id ||
      conversation.updatedAt === 0 ||
      conversation.messages.length === 0
    ) {
      return;
    }

    // Debounce saves (only save 500ms after last change)
    pendingSaveRef.current = conversation;
    saveTimeoutRef.current = setTimeout(async () => {
      // One save at a time. A change that arrives during a save stays in
      // pendingSaveRef and is written right after, instead of being dropped.
      if (isSavingRef.current) return;
      isSavingRef.current = true;
      try {
        while (pendingSaveRef.current) {
          const next = pendingSaveRef.current;
          pendingSaveRef.current = null;
          try {
            await saveConversation(next);
          } catch (error) {
            console.error("Failed to save system audio conversation:", error);
          }
        }
      } finally {
        isSavingRef.current = false;
      }
    }, CONVERSATION_SAVE_DEBOUNCE_MS);

    // Cleanup on unmount or dependency change
    return () => {
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
      }
    };
  }, [
    conversation.messages.length,
    conversation.title,
    conversation.id,
    conversation.updatedAt,
  ]);

  const startNewConversation = useCallback(() => {
    setConversation({
      id: generateConversationId("sysaudio"),
      title: "",
      messages: [],
      createdAt: 0,
      updatedAt: 0,
    });
    setLastTranscription("");
    setLastAIResponse("");
    setError("");
    setSetupRequired(false);
    setIsProcessing(false);
    setIsAIProcessing(false);
    setIsPopoverOpen(false);
    setUseSystemPrompt(true);
  }, []);

  // Update VAD configuration
  const updateVadConfiguration = useCallback(async (config: VadConfig) => {
    try {
      setVadConfig(config);
      safeLocalStorage.setItem("vad_config", JSON.stringify(config));
      await invoke("update_vad_config", { config });
    } catch (error) {
      console.error("Failed to update VAD config:", error);
    }
  }, []);

  // Switching mode during a session must also swap the backend capture:
  // otherwise the auto-detect capture keeps the slot and "Start Recording"
  // in manual mode fails with "Capture already running".
  const prevVadEnabledRef = useRef(vadConfig.enabled);
  useEffect(() => {
    const modeChanged = prevVadEnabledRef.current !== vadConfig.enabled;
    prevVadEnabledRef.current = vadConfig.enabled;
    if (!capturing) return;

    setIsContinuousMode(!vadConfig.enabled);
    if (!vadConfig.enabled) {
      setIsRecordingInContinuousMode(false);
    }
    if (!modeChanged) return;

    (async () => {
      try {
        await invoke("stop_system_audio_capture");
        setRecordingProgress(0);
        setIsProcessing(false);
        if (vadConfig.enabled) {
          const deviceId =
            selectedAudioDevices.output.id !== "default"
              ? selectedAudioDevices.output.id
              : null;
          await invoke("start_system_audio_capture", {
            vadConfig,
            deviceId,
            localStt: { enabled: isLocalSttEnabled() },
          });
        }
      } catch (err) {
        console.error("Failed to switch capture mode:", err);
        setError(`Failed to switch mode: ${err}`);
      }
    })();
    // Only a mode switch or session start/stop should run this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vadConfig.enabled, capturing]);

  // Keyboard arrow key support for scrolling (local shortcut)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isPopoverOpen) return;

      const scrollElement = scrollAreaRef.current?.querySelector(
        "[data-radix-scroll-area-viewport]"
      ) as HTMLElement;

      if (!scrollElement) return;

      const scrollAmount = 100; // pixels to scroll

      if (e.key === "ArrowDown") {
        e.preventDefault();
        scrollElement.scrollBy({ top: scrollAmount, behavior: "smooth" });
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        scrollElement.scrollBy({ top: -scrollAmount, behavior: "smooth" });
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isPopoverOpen]);

  // Keyboard shortcuts for continuous mode recording (local shortcuts)
  useEffect(() => {
    const handleRecordingShortcuts = (e: KeyboardEvent) => {
      if (!isPopoverOpen || !isContinuousMode) return;
      if (isProcessing || isAIProcessing) return;

      // Enter: Start recording (when not recording) or Stop & Send (when recording)
      if (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        if (!isRecordingInContinuousMode) {
          startContinuousRecording();
        } else {
          manualStopAndSend();
        }
      }

      // Escape: Ignore recording (when recording)
      if (e.key === "Escape" && isRecordingInContinuousMode) {
        e.preventDefault();
        ignoreContinuousRecording();
      }

      // Space: Start recording (when not recording) - only if not typing in input
      if (
        e.key === " " &&
        !isRecordingInContinuousMode &&
        !e.metaKey &&
        !e.ctrlKey &&
        !(e.target instanceof HTMLInputElement) &&
        !(e.target instanceof HTMLTextAreaElement)
      ) {
        e.preventDefault();
        startContinuousRecording();
      }
    };

    window.addEventListener("keydown", handleRecordingShortcuts);
    return () =>
      window.removeEventListener("keydown", handleRecordingShortcuts);
  }, [
    isPopoverOpen,
    isContinuousMode,
    isRecordingInContinuousMode,
    isProcessing,
    isAIProcessing,
    startContinuousRecording,
    manualStopAndSend,
    ignoreContinuousRecording,
  ]);

  return {
    capturing,
    isProcessing,
    isAIProcessing,
    lastTranscription,
    lastAIResponse,
    error,
    setupRequired,
    startCapture,
    stopCapture,
    handleSetup,
    isPopoverOpen,
    setIsPopoverOpen,
    // Conversation management
    conversation,
    setConversation,
    // AI processing
    processWithAI,
    // Context management
    useSystemPrompt,
    setUseSystemPrompt: updateUseSystemPrompt,
    contextContent,
    setContextContent: updateContextContent,
    startNewConversation,
    // Window resize
    resizeWindow,
    quickActions,
    addQuickAction,
    removeQuickAction,
    isManagingQuickActions,
    setIsManagingQuickActions,
    showQuickActions,
    setShowQuickActions,
    handleQuickActionClick,
    // VAD configuration
    vadConfig,
    updateVadConfiguration,
    // Continuous recording
    isContinuousMode,
    isRecordingInContinuousMode,
    recordingProgress,
    manualStopAndSend,
    startContinuousRecording,
    ignoreContinuousRecording,
    // Scroll area ref for keyboard navigation
    scrollAreaRef,
  };
}

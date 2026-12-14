import { createContext, useContext, useEffect, useState } from "react";
import { STORAGE_KEYS } from "@/config/";

type Theme = "dark" | "light" | "system";

type ThemeProviderProps = {
  children: React.ReactNode;
  defaultTheme?: Theme;
  storageKey?: string;
};

type ThemeProviderState = {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  transparency: number;
  onSetTransparency: (transparency: number) => void;
  /** Fewer visual effects (no blur, no animations) for slow machines. */
  liteMode: boolean;
  onSetLiteMode: (enabled: boolean) => void;
};

const initialState: ThemeProviderState = {
  theme: "system",
  setTheme: () => null,
  transparency: 10,
  onSetTransparency: () => null,
  liteMode: false,
  onSetLiteMode: () => null,
};

/**
 * Lite mode starts on for machines with 4 or fewer CPU threads (or under
 * 4 GB of memory, where the browser reports it). The user can change it.
 */
const isLowEndDevice = (): boolean => {
  const threads = navigator.hardwareConcurrency || 0;
  const memoryGb = (navigator as Navigator & { deviceMemory?: number })
    .deviceMemory;
  return (threads > 0 && threads <= 4) || (memoryGb !== undefined && memoryGb < 4);
};

const ThemeProviderContext = createContext<ThemeProviderState>(initialState);

export function ThemeProvider({
  children,
  defaultTheme = "system",
  storageKey = STORAGE_KEYS.THEME,
  ...props
}: ThemeProviderProps) {
  const [theme, setTheme] = useState<Theme>(
    () => (localStorage.getItem(storageKey) as Theme) || defaultTheme
  );
  const [transparency, setTransparency] = useState<number>(() => {
    const stored = localStorage.getItem(STORAGE_KEYS.TRANSPARENCY);
    const parsed = stored ? parseInt(stored, 10) : NaN;
    return Number.isFinite(parsed) ? Math.min(100, Math.max(0, parsed)) : 10;
  });
  const [liteMode, setLiteMode] = useState<boolean>(() => {
    const stored = localStorage.getItem(STORAGE_KEYS.LITE_MODE);
    return stored ? stored === "on" : isLowEndDevice();
  });

  const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
  const isSystemThemeDark = mediaQuery.matches;

  useEffect(() => {
    const handleStorageChange = (e: StorageEvent) => {
      if (e.key === STORAGE_KEYS.TRANSPARENCY && e.newValue) {
        const parsed = parseInt(e.newValue, 10);
        if (Number.isFinite(parsed)) setTransparency(parsed);
      }
      // Keeps the main window and the dashboard in sync.
      if (e.key === STORAGE_KEYS.LITE_MODE && e.newValue) {
        setLiteMode(e.newValue === "on");
      }
      if (e.key === storageKey && e.newValue) {
        setTheme(e.newValue as Theme);
      }
    };

    window.addEventListener("storage", handleStorageChange);
    return () => window.removeEventListener("storage", handleStorageChange);
  }, [storageKey]);

  useEffect(() => {
    const root = window.document.documentElement;

    const applyTheme = (currentTheme: Theme) => {
      root.classList.remove("light", "dark");

      if (currentTheme === "system") {
        const systemTheme = mediaQuery.matches ? "dark" : "light";
        root.classList.add(systemTheme);
      } else {
        root.classList.add(currentTheme);
      }
    };

    const updateTheme = () => {
      if (theme === "system") {
        applyTheme("system");
      }
    };

    applyTheme(theme);

    if (theme === "system") {
      mediaQuery.addEventListener("change", updateTheme);
    }

    return () => {
      if (theme === "system") {
        mediaQuery.removeEventListener("change", updateTheme);
      }
    };
  }, [theme]);

  // Apply transparency globally
  useEffect(() => {
    const root = window.document.documentElement;
    const opacity = (100 - transparency) / 100;

    // Apply opacity to CSS variables
    root.style.setProperty("--opacity", opacity.toString());

    // Background blur is the most expensive effect on integrated GPUs, so
    // lite mode turns it off.
    if (transparency > 0 && !liteMode) {
      root.style.setProperty("--backdrop-blur", "blur(12px)");
    } else {
      root.style.setProperty("--backdrop-blur", "none");
    }
  }, [transparency, liteMode]);

  // `data-lite` lets CSS drop blur and animations (see global.css).
  useEffect(() => {
    document.documentElement.dataset.lite = liteMode ? "on" : "off";
  }, [liteMode]);

  const onSetTransparency = (transparency: number) => {
    localStorage.setItem(STORAGE_KEYS.TRANSPARENCY, transparency.toString());
    setTransparency(transparency);
  };

  const onSetLiteMode = (enabled: boolean) => {
    localStorage.setItem(STORAGE_KEYS.LITE_MODE, enabled ? "on" : "off");
    setLiteMode(enabled);
  };

  const value = {
    theme,
    setTheme: (newTheme: Theme) => {
      localStorage.setItem(storageKey, newTheme);
      setTheme(newTheme);
    },
    isSystemThemeDark,
    transparency,
    onSetTransparency,
    liteMode,
    onSetLiteMode,
  };

  return (
    <ThemeProviderContext.Provider {...props} value={value}>
      {children}
    </ThemeProviderContext.Provider>
  );
}

export const useTheme = () => {
  const context = useContext(ThemeProviderContext);

  if (context === undefined)
    throw new Error("useTheme must be used within a ThemeProvider");

  return context;
};

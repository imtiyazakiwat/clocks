import { Switch, Label, Header } from "@/components";
import { useClickThroughSetting } from "@/hooks/useClickThrough";

export const ClickThroughToggle = () => {
  const { enabled, setEnabled } = useClickThroughSetting();

  return (
    <div id="click-through" className="space-y-2">
      <Header
        title="Click Through Empty Space"
        description="Let clicks on the empty, transparent parts of the Clocks window reach the apps underneath"
        isMainTitle
      />
      <div className="flex items-center justify-between">
        <div>
          <Label className="text-sm font-medium">
            {enabled ? "Click-through is on" : "Click-through is off"}
          </Label>
          <p className="text-xs text-muted-foreground mt-1">
            {enabled
              ? "Only the visible bar and popovers take clicks (default)"
              : "The whole Clocks window takes clicks, as in older versions"}
          </p>
        </div>
        <Switch
          checked={enabled}
          onCheckedChange={setEnabled}
          aria-label="Toggle click-through"
        />
      </div>
    </div>
  );
};

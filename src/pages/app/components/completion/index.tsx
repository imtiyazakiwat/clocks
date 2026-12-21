import { useCompletion } from "@/hooks";
import { Screenshot } from "./Screenshot";
import { Files } from "./Files";
import { Audio } from "./Audio";
import { Input } from "./Input";
import { MIC_INPUT_ENABLED } from "@/config";

export const Completion = ({
  isHidden,
  showResponse = true,
}: {
  isHidden: boolean;
  /** False hides the AI answer card without clearing it. */
  showResponse?: boolean;
}) => {
  const completion = useCompletion();

  return (
    <>
      {MIC_INPUT_ENABLED && <Audio {...completion} />}
      <Input {...completion} isHidden={isHidden} showResponse={showResponse} />
      <Screenshot {...completion} />
      <Files {...completion} />
    </>
  );
};

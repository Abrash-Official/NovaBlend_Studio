import { create } from "zustand";

export interface MaskEditTarget {
  /** Adjustment clip whose grade mask is being edited */
  gradeClipId: string;
  /** Video clip the mask is drawn over (null = top video in the preview) */
  videoClipId: string | null;
}

/** UI-only state for the Adjust panel (not saved, not part of undo). */
interface GradeUiState {
  maskEdit: MaskEditTarget | null;
  setMaskEdit: (v: MaskEditTarget | null) => void;
}

export const useGradeUi = create<GradeUiState>((set) => ({
  maskEdit: null,
  setMaskEdit: (v) => set({ maskEdit: v }),
}));

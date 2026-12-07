/** A /notes/scan page body as a node serves it. */
export interface ScanPageBody {
  readonly height: number;
  readonly fromHeight: number;
  readonly nextHeight: number | null;
  readonly scanAccVersion: number;
  readonly blocks: readonly Readonly<Record<string, unknown>>[];
}
/** Recorded /notes/scan pages of the M4 v28 regtest chain, heights 418..457 (tests only). */
export const m4V28ScanPages: {
  readonly description: string;
  readonly network: "regtest";
  readonly fromHeight: number;
  readonly toHeight: number;
  /** The cursor before fromHeight, for scanNotesForViewKeys expectedStart. */
  readonly expectedStart: { readonly height: number; readonly leafCount: number; readonly noteRoot: string };
  /** scanAcc of the block before fromHeight. */
  readonly scanAccBefore: string;
  readonly kinds: Readonly<Record<string, number>>;
  readonly tip: { readonly height: number; readonly stateRoot: string };
  /** GET /notes/scan-commitment/:toHeight */
  readonly scanCommitment: Readonly<Record<string, unknown>>;
  readonly pages: readonly { readonly path: string; readonly body: ScanPageBody }[];
};

import type { Episode, EpisodeCloseReason } from "../episodes/types.js";
import type { EpisodeId, NodeId, Sha256, UnitId } from "../types/identity.js";
import type { ToolResultNode } from "../types/transcript.js";
import type { ProcessingUnit } from "../units/types.js";
import type { KeptLineSpan } from "../verdicts/types.js";
import type { RemovalCancellation } from "./survivors.js";

export type Level1Rule =
  | "stale-exact-reread"
  | "closed-episode"
  | "byte-identical-duplicates"
  | "oversized-observation";

export interface StaleExactRereadProof {
  readonly rule: "stale-exact-reread";
  readonly targetKey: string;
  readonly contentSha256: Sha256;
  readonly byteLength: number;
  readonly survivorUnitId: UnitId;
  readonly survivorNodeId: NodeId;
}

export interface ClosedEpisodeProof {
  readonly rule: "closed-episode";
  readonly episodeId: EpisodeId;
  readonly targetKey: string;
  readonly closeReason: EpisodeCloseReason;
  readonly closedAtStep: number;
  readonly missNodeIds: readonly NodeId[];
  readonly nodeId: NodeId;
}

export interface ByteIdenticalDuplicatesProof {
  readonly rule: "byte-identical-duplicates";
  readonly contentSha256: Sha256;
  readonly byteLength: number;
  readonly keptUnitId: UnitId;
  readonly removedUnitIds: readonly UnitId[];
}

export interface OversizedObservationProof {
  readonly rule: "oversized-observation";
  readonly nodeId: NodeId;
  readonly lineCount: number;
  readonly keptHeadLines: number;
  readonly keptTailLines: number;
  readonly capBytes: number;
  readonly ageSteps: number;
}

export type Level1Proof =
  | StaleExactRereadProof
  | ClosedEpisodeProof
  | ByteIdenticalDuplicatesProof
  | OversizedObservationProof;

export type Level1Removal =
  | {
      readonly unitId: UnitId;
      readonly rule: "stale-exact-reread";
      readonly proof: StaleExactRereadProof;
    }
  | {
      readonly unitId: UnitId;
      readonly rule: "closed-episode";
      readonly proof: ClosedEpisodeProof;
    }
  | {
      readonly unitId: UnitId;
      readonly rule: "byte-identical-duplicates";
      readonly proof: ByteIdenticalDuplicatesProof;
    }
  | {
      readonly unitId: UnitId;
      readonly rule: "oversized-observation";
      readonly action: "forgetlines";
      readonly ranges: readonly KeptLineSpan[];
      readonly proof: OversizedObservationProof;
    };

export interface Level1PrunePlan {
  readonly removals: readonly Level1Removal[];
  readonly kept: readonly UnitId[];
  readonly cancellations: readonly RemovalCancellation<Level1Rule>[];
}

export interface Level1PruneInput {
  readonly units: readonly ProcessingUnit[];
  readonly nodes: readonly ToolResultNode[];
  readonly episodes: readonly Episode[];
  readonly observationCap?: ObservationCapOptions;
}

export interface ObservationCapOptions {
  readonly enabled: boolean;
  readonly capBytes: number;
  readonly keepHeadLines: number;
  readonly keepTailLines: number;
  readonly minAgeSteps: number;
  readonly minFreedBytes: number;
  readonly currentStepOrdinal: number;
}

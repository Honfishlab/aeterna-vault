export interface ArchivistItem {
  id: string;
  title: string;
  caption: string;
  date: string;
  kind: 'photo' | 'video' | 'document';
  thumbnailUrl?: string;
  mediaUrl?: string;
  possibleDuplicate?: boolean;
}

export interface ArchivistGroup {
  id: string;
  title: string;
  description: string;
  needsReview: boolean;
  items: ArchivistItem[];
}

export interface ArchivistProposal {
  sourceCount: number;
  sourceTotal: number;
  generatedAt: string;
  method: 'ai' | 'rules';
  possibleDuplicateCount: number;
  groups: ArchivistGroup[];
}

export interface ArchivistProjectSummary {
  id: string;
  title: string;
  brief: string;
  useAi: boolean;
  sourceAlbum: string;
  status: 'draft' | 'analyzing' | 'review' | 'approved';
  createdAt: string;
  updatedAt: string;
  approvedAt: string | null;
  albumCount: number;
  itemCount: number;
}

export interface ArchivistProject extends ArchivistProjectSummary {
  proposal?: ArchivistProposal;
  approvedGroups?: ArchivistGroup[];
}

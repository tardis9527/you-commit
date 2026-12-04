import type { Commit } from './historyGit';

export interface GraphEdge {
  from: number;
  to: number;
  start: 'top' | 'middle';
  end: 'middle' | 'bottom';
  color: number;
}

export interface GraphRow {
  commit: Commit;
  lane: number;
  color: number;
  width: number;
  edges: GraphEdge[];
}

interface Lane {
  hash: string;
  color: number;
}

export class GraphLayout {
  private lanes: Array<Lane | undefined> = [];
  private nextColor = 0;

  append(commits: Commit[]): GraphRow[] {
    return commits.map((commit) => this.add(commit));
  }

  private add(commit: Commit): GraphRow {
    const previous = this.lanes.slice();
    const existing = previous.findIndex((lane) => lane?.hash === commit.hash);
    let lane = existing;
    if (lane < 0) {
      const free = previous.indexOf(undefined);
      lane = free < 0 ? previous.length : free;
    }
    const color = previous[lane]?.color ?? this.nextColor++;
    this.lanes[lane] = undefined;
    const edges: GraphEdge[] = [];
    previous.forEach((entry, index) => {
      if (entry)
        edges.push({
          from: index,
          to: index,
          start: 'top',
          end: index === existing ? 'middle' : 'bottom',
          color: entry.color,
        });
    });
    commit.parents.forEach((parent, index) => {
      let target = this.lanes.findIndex((entry) => entry?.hash === parent);
      if (target < 0) {
        target = index === 0 ? lane : this.lanes.indexOf(undefined, lane + 1);
        if (target < 0) target = this.lanes.length;
        this.lanes[target] = { hash: parent, color: index === 0 ? color : this.nextColor++ };
      }
      edges.push({
        from: lane,
        to: target,
        start: 'middle',
        end: 'bottom',
        color: this.lanes[target]!.color,
      });
    });
    while (this.lanes.length && !this.lanes[this.lanes.length - 1]) this.lanes.pop();
    return {
      commit,
      lane,
      color,
      width: Math.max(lane + 1, previous.length, this.lanes.length),
      edges,
    };
  }
}

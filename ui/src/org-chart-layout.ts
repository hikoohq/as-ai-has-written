import type {
  OrgChartDocument,
  OrgChartRelation,
  OrgChartRelationKind,
} from "./org-chart-types.js";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LayoutNode {
  memberId: string;
  tier: "lead" | "staff" | "squad" | "standby";
  squadIndex: number; // -1 for top tier
  rect: Rect;
}

export interface LayoutSquadBox {
  squadId: string;
  index: number;
  name: string;
  focus?: string;
  boxed: boolean;
  rect: Rect;
  activeCount: number;
  standbyCount: number;
  standbyDividerY?: number;
}

export interface OrthogonalSegment {
  id: string;
  d: string;
  dashed?: boolean;
}

export interface SpotlightEdgePath {
  id: string;
  relation: OrgChartRelation;
  kind: OrgChartRelationKind;
  d: string;
  label?: string;
  labelX: number;
  labelY: number;
  labelW: number;
}

export interface OrgTreeLayout {
  width: number;
  height: number;
  busY: number;
  bottomCorridorY: number;
  nodes: LayoutNode[];
  nodeMap: ReadonlyMap<string, LayoutNode>;
  squads: LayoutSquadBox[];
  baseSegments: OrthogonalSegment[];
}

export const CARD_W = 246;
export const CARD_H = 74;
export const TOP_CARD_W = 262;
export const TOP_CARD_H = 78;
const STANDBY_H = 42;
const CARD_GAP_Y = 12;
const FLAT_GAP_X = 24;
const SQUAD_PAD_X = 16;
const SQUAD_HEAD_H = 44;
const SQUAD_PAD_BOTTOM = 16;
const STANDBY_GAP_TOP = 16;
const SQUAD_GAP_X = 52;
const STAFF_GAP_X = 72;
const STAFF_GAP_Y = 12;
const BUS_GAP_TOP = 34;
const BUS_GAP_BOTTOM = 36;
const CANVAS_PAD_X = 68;
const CANVAS_PAD_TOP = 30;
const CANVAS_PAD_BOTTOM = 72;

export function computeOrgTreeLayout(chart: OrgChartDocument): OrgTreeLayout {
  const nodes: LayoutNode[] = [];
  const squads: LayoutSquadBox[] = [];
  const baseSegments: OrthogonalSegment[] = [];

  const hasLead = Boolean(chart.top.leadId);
  const staffIds = chart.top.staffIds;
  const hasTop = hasLead || staffIds.length > 0;

  // 1. Measure squad row width & individual squad heights (100% heterogeneous).
  const isFlatSingle = chart.squads.length === 1;
  const flatCols = isFlatSingle
    ? Math.max(1, Math.min(4, chart.squads[0].memberIds.length || chart.squads[0].standbyIds?.length || 1))
    : 1;
  const flatRowGapY = isFlatSingle && chart.squads[0].memberIds.length > flatCols ? 26 : CARD_GAP_Y;

  const squadWidths: number[] = [];
  const squadHeights: number[] = [];

  if (isFlatSingle) {
    const sq = chart.squads[0];
    const activeRows = Math.ceil(sq.memberIds.length / flatCols);
    const standbyCount = sq.standbyIds?.length ?? 0;
    const standbyRows = standbyCount ? Math.ceil(standbyCount / flatCols) : 0;
    const contentW = flatCols * CARD_W + (flatCols - 1) * FLAT_GAP_X;
    let contentH = activeRows > 0 ? activeRows * CARD_H + (activeRows - 1) * flatRowGapY : 0;
    if (standbyRows > 0) {
      contentH += (contentH > 0 ? STANDBY_GAP_TOP + 12 : 0) + standbyRows * STANDBY_H + (standbyRows - 1) * 10;
    }
    squadWidths.push(contentW);
    squadHeights.push(Math.max(CARD_H, contentH));
  } else {
    for (const sq of chart.squads) {
      const activeCount = sq.memberIds.length;
      const standbyCount = sq.standbyIds?.length ?? 0;
      const w = CARD_W + SQUAD_PAD_X * 2;
      let h = SQUAD_HEAD_H + SQUAD_PAD_BOTTOM;
      if (activeCount > 0) {
        h += activeCount * CARD_H + (activeCount - 1) * CARD_GAP_Y;
      }
      if (standbyCount > 0) {
        h += (activeCount > 0 ? STANDBY_GAP_TOP + 12 : 4) + standbyCount * STANDBY_H + (standbyCount - 1) * 8;
      }
      squadWidths.push(w);
      squadHeights.push(Math.max(SQUAD_HEAD_H + CARD_H + SQUAD_PAD_BOTTOM, h));
    }
  }

  const totalSquadsW = squadWidths.length
    ? squadWidths.reduce((sum, w) => sum + w, 0) + (squadWidths.length - 1) * SQUAD_GAP_X
    : 0;

  // 2. Measure top tier so centered lead + right side-mounted staff never clip or skew center.
  const staffCols = staffIds.length >= 4 ? 2 : staffIds.length > 0 ? 1 : 0;
  const staffRows = staffCols > 0 ? Math.ceil(staffIds.length / staffCols) : 0;
  const staffBlockW = staffCols > 0 ? staffCols * CARD_W + (staffCols - 1) * 16 : 0;
  const staffBlockH = staffRows > 0 ? staffRows * CARD_H + (staffRows - 1) * STAFF_GAP_Y : 0;

  // Keep lead centered on canvas midline: symmetrical width needs 2 * (TOP_CARD_W/2 + STAFF_GAP_X + staffBlockW).
  const topSymWidth = hasLead
    ? staffCols > 0
      ? TOP_CARD_W + 2 * (STAFF_GAP_X + staffBlockW)
      : TOP_CARD_W
    : staffIds.length > 0
      ? staffIds.length * CARD_W + (staffIds.length - 1) * FLAT_GAP_X
      : 0;

  const contentW = Math.max(totalSquadsW, topSymWidth, TOP_CARD_W);
  const canvasW = contentW + CANVAS_PAD_X * 2;
  const centerX = Math.round(canvasW / 2);

  // 3. Place top tier (lead centered, staff mounted to the right without pushing lead off-center).
  let topBottomY = CANVAS_PAD_TOP;
  let leadRect: Rect | null = null;
  const topStaffCentersX: number[] = [];

  if (hasLead && chart.top.leadId) {
    const leadX = Math.round(centerX - TOP_CARD_W / 2);
    const leadY = CANVAS_PAD_TOP + Math.max(0, Math.round((staffBlockH - TOP_CARD_H) / 2));
    leadRect = { x: leadX, y: leadY, w: TOP_CARD_W, h: TOP_CARD_H };
    nodes.push({ memberId: chart.top.leadId, tier: "lead", squadIndex: -1, rect: leadRect });
    topBottomY = Math.max(topBottomY, leadRect.y + leadRect.h);

    if (staffIds.length > 0) {
      const staffStartX = leadRect.x + leadRect.w + STAFF_GAP_X;
      const staffStartY = CANVAS_PAD_TOP + Math.max(0, Math.round((TOP_CARD_H - staffBlockH) / 2));
      const leadMidY = Math.round(leadRect.y + leadRect.h / 2);
      const branchX = Math.round(leadRect.x + leadRect.w + STAFF_GAP_X / 2);

      const staffCentersY: number[] = [];
      staffIds.forEach((sid, idx) => {
        const col = Math.floor(idx / staffRows);
        const row = idx % staffRows;
        const x = staffStartX + col * (CARD_W + 16);
        const y = staffStartY + row * (CARD_H + STAFF_GAP_Y);
        const rect: Rect = { x, y, w: CARD_W, h: CARD_H };
        nodes.push({ memberId: sid, tier: "staff", squadIndex: -1, rect });
        topBottomY = Math.max(topBottomY, y + CARD_H);
        const cy = Math.round(y + CARD_H / 2);
        if (col === 0) staffCentersY.push(cy);
        else baseSegments.push({ id: `staff-col-link-${idx}`, d: `M ${x - 16} ${cy} L ${x} ${cy}`, dashed: true });
      });

      if (staffIds.length === 1) {
        const targetY = staffCentersY[0];
        baseSegments.push({
          id: "staff-arm-0",
          d: `M ${leadRect.x + leadRect.w} ${leadMidY} L ${staffStartX} ${targetY}`,
          dashed: true,
        });
      } else {
        const minY = Math.min(leadMidY, ...staffCentersY);
        const maxY = Math.max(leadMidY, ...staffCentersY);
        baseSegments.push({
          id: "staff-trunk",
          d: `M ${leadRect.x + leadRect.w} ${leadMidY} L ${branchX} ${leadMidY} M ${branchX} ${minY} L ${branchX} ${maxY}`,
          dashed: true,
        });
        staffCentersY.forEach((cy, idx) => {
          baseSegments.push({
            id: `staff-branch-${idx}`,
            d: `M ${branchX} ${cy} L ${staffStartX} ${cy}`,
            dashed: true,
          });
        });
      }
    }
  } else if (staffIds.length > 0) {
    const startX = Math.round(centerX - (staffIds.length * CARD_W + (staffIds.length - 1) * FLAT_GAP_X) / 2);
    staffIds.forEach((sid, idx) => {
      const rect: Rect = { x: startX + idx * (CARD_W + FLAT_GAP_X), y: CANVAS_PAD_TOP, w: CARD_W, h: CARD_H };
      nodes.push({ memberId: sid, tier: "staff", squadIndex: -1, rect });
      topBottomY = Math.max(topBottomY, rect.y + rect.h);
      topStaffCentersX.push(Math.round(rect.x + CARD_W / 2));
    });
  }

  // 4. Place squads below top tier + pure 90-degree orthogonal trunk/bus/drops (0 crossed lines).
  const busY = hasTop ? topBottomY + BUS_GAP_TOP : CANVAS_PAD_TOP;
  const squadTopY = hasTop ? busY + BUS_GAP_BOTTOM : CANVAS_PAD_TOP;
  let maxBottomY = topBottomY;

  if (chart.squads.length > 0) {
    const rowStartX = Math.round(centerX - totalSquadsW / 2);
    const dropTargetsX: number[] = [];
    const extraFlatRows: Array<{ rowTop: number; centersX: number[] }> = [];

    if (isFlatSingle) {
      const sq = chart.squads[0];
      const boxRect: Rect = { x: rowStartX, y: squadTopY, w: squadWidths[0], h: squadHeights[0] };
      let standbyDividerY: number | undefined;
      const activeRows = Math.ceil(sq.memberIds.length / flatCols);
      sq.memberIds.forEach((mid, idx) => {
        const col = idx % flatCols;
        const row = Math.floor(idx / flatCols);
        const rowItems = Math.min(flatCols, sq.memberIds.length - row * flatCols);
        const rowW = rowItems * CARD_W + (rowItems - 1) * FLAT_GAP_X;
        const x = Math.round(centerX - rowW / 2) + col * (CARD_W + FLAT_GAP_X);
        const y = squadTopY + row * (CARD_H + flatRowGapY);
        const rect: Rect = { x, y, w: CARD_W, h: CARD_H };
        nodes.push({ memberId: mid, tier: "squad", squadIndex: 0, rect });
        const cx = Math.round(x + CARD_W / 2);
        if (row === 0) dropTargetsX.push(cx);
        else {
          let entry = extraFlatRows[row - 1];
          if (!entry) { entry = { rowTop: y, centersX: [] }; extraFlatRows[row - 1] = entry; }
          entry.centersX.push(cx);
        }
        maxBottomY = Math.max(maxBottomY, y + CARD_H);
      });
      const standbyIds = sq.standbyIds ?? [];
      if (standbyIds.length > 0) {
        const activeBottom = activeRows > 0 ? squadTopY + activeRows * CARD_H + (activeRows - 1) * flatRowGapY : squadTopY;
        standbyDividerY = activeRows > 0 ? activeBottom + Math.round(STANDBY_GAP_TOP / 2) : undefined;
        const standbyTop = activeRows > 0 ? activeBottom + STANDBY_GAP_TOP + 12 : squadTopY;
        standbyIds.forEach((mid, idx) => {
          const col = idx % flatCols;
          const row = Math.floor(idx / flatCols);
          const rowItems = Math.min(flatCols, standbyIds.length - row * flatCols);
          const rowW = rowItems * CARD_W + (rowItems - 1) * FLAT_GAP_X;
          const x = Math.round(centerX - rowW / 2) + col * (CARD_W + FLAT_GAP_X);
          const y = standbyTop + row * (STANDBY_H + 10);
          nodes.push({ memberId: mid, tier: "standby", squadIndex: 0, rect: { x, y, w: CARD_W, h: STANDBY_H } });
          maxBottomY = Math.max(maxBottomY, y + STANDBY_H);
        });
      }
      squads.push({
        squadId: sq.id,
        index: 0,
        name: sq.name,
        focus: sq.focus,
        boxed: false,
        rect: boxRect,
        activeCount: sq.memberIds.length,
        standbyCount: standbyIds.length,
        standbyDividerY,
      });
    } else {
      let cursorX = rowStartX;
      chart.squads.forEach((sq, sqIdx) => {
        const w = squadWidths[sqIdx];
        const h = squadHeights[sqIdx];
        const boxRect: Rect = { x: cursorX, y: squadTopY, w, h };
        dropTargetsX.push(Math.round(cursorX + w / 2));
        let cardY = squadTopY + SQUAD_HEAD_H;
        sq.memberIds.forEach((mid, idx) => {
          const y = cardY + idx * (CARD_H + CARD_GAP_Y);
          nodes.push({
            memberId: mid,
            tier: "squad",
            squadIndex: sqIdx,
            rect: { x: cursorX + SQUAD_PAD_X, y, w: CARD_W, h: CARD_H },
          });
        });
        const activeBottom = sq.memberIds.length
          ? cardY + sq.memberIds.length * CARD_H + (sq.memberIds.length - 1) * CARD_GAP_Y
          : cardY;
        const standbyIds = sq.standbyIds ?? [];
        let standbyDividerY: number | undefined;
        if (standbyIds.length > 0) {
          standbyDividerY = sq.memberIds.length ? activeBottom + Math.round(STANDBY_GAP_TOP / 2) : activeBottom + 2;
          const sTop = sq.memberIds.length ? activeBottom + STANDBY_GAP_TOP + 12 : activeBottom + 4;
          standbyIds.forEach((mid, idx) => {
            const y = sTop + idx * (STANDBY_H + 8);
            nodes.push({
              memberId: mid,
              tier: "standby",
              squadIndex: sqIdx,
              rect: { x: cursorX + SQUAD_PAD_X, y, w: CARD_W, h: STANDBY_H },
            });
          });
        }
        squads.push({
          squadId: sq.id,
          index: sqIdx,
          name: sq.name,
          focus: sq.focus,
          boxed: true,
          rect: boxRect,
          activeCount: sq.memberIds.length,
          standbyCount: standbyIds.length,
          standbyDividerY,
        });
        maxBottomY = Math.max(maxBottomY, squadTopY + h);
        cursorX += w + SQUAD_GAP_X;
      });
    }

    // Draw orthogonal trunk + horizontal bus + vertical drops when top tier exists.
    if (hasTop && dropTargetsX.length > 0) {
      const trunkX = leadRect ? Math.round(leadRect.x + leadRect.w / 2) : centerX;
      if (!leadRect && topStaffCentersX.length >= 2) {
        const joinY = topBottomY + Math.round(BUS_GAP_TOP / 2);
        topStaffCentersX.forEach((sx, idx) => {
          baseSegments.push({ id: `top-staff-drop-${idx}`, d: `M ${sx} ${topBottomY} L ${sx} ${joinY}` });
        });
        baseSegments.push({
          id: "top-staff-join",
          d: `M ${Math.min(...topStaffCentersX)} ${joinY} L ${Math.max(...topStaffCentersX)} ${joinY}`,
        });
        baseSegments.push({ id: "trunk-stem", d: `M ${trunkX} ${joinY} L ${trunkX} ${busY}` });
      } else {
        const trunkStartY = leadRect ? leadRect.y + leadRect.h : topBottomY;
        baseSegments.push({ id: "trunk-stem", d: `M ${trunkX} ${trunkStartY} L ${trunkX} ${busY}` });
      }
      const flatSpineX = extraFlatRows.length ? Math.max(18, rowStartX - 18) : null;
      const busPoints = flatSpineX !== null ? [trunkX, flatSpineX, ...dropTargetsX] : [trunkX, ...dropTargetsX];
      const minX = Math.min(...busPoints);
      const maxX = Math.max(...busPoints);
      if (maxX > minX) {
        baseSegments.push({ id: "trunk-bus", d: `M ${minX} ${busY} L ${maxX} ${busY}` });
      }
      dropTargetsX.forEach((tx, idx) => {
        baseSegments.push({ id: `trunk-drop-${idx}`, d: `M ${tx} ${busY} L ${tx} ${squadTopY}` });
      });
      if (flatSpineX !== null) {
        const lastSubY = extraFlatRows[extraFlatRows.length - 1].rowTop - Math.round(flatRowGapY / 2);
        baseSegments.push({ id: "flat-spine", d: `M ${flatSpineX} ${busY} L ${flatSpineX} ${lastSubY}` });
        extraFlatRows.forEach((entry, rIdx) => {
          const subY = entry.rowTop - Math.round(flatRowGapY / 2);
          const maxRowX = Math.max(...entry.centersX);
          baseSegments.push({ id: `flat-row-bus-${rIdx}`, d: `M ${flatSpineX} ${subY} L ${maxRowX} ${subY}` });
          entry.centersX.forEach((cx, cIdx) => {
            baseSegments.push({ id: `flat-row-drop-${rIdx}-${cIdx}`, d: `M ${cx} ${subY} L ${cx} ${entry.rowTop}` });
          });
        });
      }
    }
  }

  const bottomCorridorY = maxBottomY + 24;
  const canvasH = maxBottomY + CANVAS_PAD_BOTTOM;
  const nodeMap = new Map(nodes.map((node) => [node.memberId, node]));

  return {
    width: canvasW,
    height: canvasH,
    busY,
    bottomCorridorY,
    nodes,
    nodeMap,
    squads,
    baseSegments,
  };
}

function estimateLabelWidth(text: string): number {
  let units = 0;
  for (const ch of text) units += ch.charCodeAt(0) > 127 ? 11.5 : 6.8;
  return Math.max(44, Math.ceil(units + 16));
}

function rectsOverlap(a: Rect, b: Rect, pad = 4): boolean {
  return !(a.x + a.w + pad <= b.x || b.x + b.w + pad <= a.x || a.y + a.h + pad <= b.y || b.y + b.h + pad <= a.y);
}

/**
 * Pure orthogonal corridor spotlight router (Guardrail 1: zero card/text overlap).
 * Routes active member's relations exclusively through reserved squad gutters,
 * horizontal bus corridor, or bottom margin corridor with staggered tracks and label pills.
 */
export function computeSpotlightPaths(
  layout: OrgTreeLayout,
  relations: readonly OrgChartRelation[],
  focusMemberId: string | null,
): SpotlightEdgePath[] {
  if (!focusMemberId) return [];
  const relevant = relations.filter(
    (rel) =>
      (rel.from === focusMemberId || rel.to === focusMemberId) &&
      layout.nodeMap.has(rel.from) &&
      layout.nodeMap.has(rel.to),
  );
  if (relevant.length === 0) return [];

  const placedLabels: Rect[] = [];
  const cardRects: Rect[] = [
    ...layout.nodes.map((n) => n.rect),
    ...layout.squads
      .filter((s) => s.boxed)
      .map((s) => ({ x: s.rect.x, y: s.rect.y, w: s.rect.w, h: SQUAD_HEAD_H })),
  ];
  const paths: SpotlightEdgePath[] = [];

  // Corridor x-channel helper for a squad card (outside the squad box border).
  const gutterX = (node: LayoutNode, side: "left" | "right", track: number): number => {
    const sq = node.squadIndex >= 0 ? layout.squads[node.squadIndex] : undefined;
    const baseLeft = sq?.boxed ? sq.rect.x : node.rect.x;
    const baseRight = sq?.boxed ? sq.rect.x + sq.rect.w : node.rect.x + node.rect.w;
    const offset = 14 + (track % 3) * 10;
    const raw = side === "left" ? baseLeft - offset : baseRight + offset;
    return Math.max(12, Math.min(layout.width - 12, raw));
  };

  relevant.forEach((rel, idx) => {
    const src = layout.nodeMap.get(rel.from)!;
    const dst = layout.nodeMap.get(rel.to)!;
    const srcMidY = Math.round(src.rect.y + src.rect.h / 2);
    const dstMidY = Math.round(dst.rect.y + dst.rect.h / 2);
    const srcCx = Math.round(src.rect.x + src.rect.w / 2);
    const dstCx = Math.round(dst.rect.x + dst.rect.w / 2);

    let d = "";
    let candX = Math.round((srcCx + dstCx) / 2);
    let candY = layout.busY;

    if (src.squadIndex >= 0 && src.squadIndex === dst.squadIndex && src.rect.x === dst.rect.x) {
      // Same vertical squad column: route cleanly in outer left/right gutter.
      const side: "left" | "right" = idx % 2 === 0 ? "left" : "right";
      const gx = gutterX(src, side, idx);
      const sx = side === "left" ? src.rect.x : src.rect.x + src.rect.w;
      const dx = side === "left" ? dst.rect.x : dst.rect.x + dst.rect.w;
      d = `M ${sx} ${srcMidY} L ${gx} ${srcMidY} L ${gx} ${dstMidY} L ${dx} ${dstMidY}`;
      candX = gx;
      candY = Math.round((srcMidY + dstMidY) / 2);
    } else if (src.squadIndex === -1 && dst.squadIndex === -1) {
      // Top tier <-> Top tier: route just above or below top cards.
      const topY = Math.min(src.rect.y, dst.rect.y) - 14 - (idx % 2) * 14;
      d = `M ${srcCx} ${src.rect.y} L ${srcCx} ${topY} L ${dstCx} ${topY} L ${dstCx} ${dst.rect.y}`;
      candX = Math.round((srcCx + dstCx) / 2);
      candY = topY;
    } else {
      // Cross-squad or Top <-> Squad: prefer the nearest horizontal corridor (upper bus vs bottom margin)
      // so top-row cross-squad edges never take a 1000px detour past lower cards.
      const bothSquad = src.squadIndex >= 0 && dst.squadIndex >= 0;
      const midCanvasY = Math.round((layout.busY + layout.bottomCorridorY) / 2);
      const useBottom = bothSquad && srcMidY > midCanvasY && dstMidY > midCanvasY;
      const corridorY = useBottom
        ? Math.min(layout.height - 16, layout.bottomCorridorY + (idx % 2) * 18)
        : layout.busY + ((idx % 3) - 1) * 14;

      const srcSide: "left" | "right" = dstCx >= srcCx ? "right" : "left";
      const dstSide: "left" | "right" = dstCx >= srcCx ? "left" : "right";

      const sx = src.squadIndex === -1 ? srcCx : srcSide === "left" ? src.rect.x : src.rect.x + src.rect.w;
      const sy = src.squadIndex === -1 ? src.rect.y + src.rect.h : srcMidY;
      const sGutterX = src.squadIndex === -1 ? srcCx : gutterX(src, srcSide, idx);

      const dx = dst.squadIndex === -1 ? dstCx : dstSide === "left" ? dst.rect.x : dst.rect.x + dst.rect.w;
      const dy = dst.squadIndex === -1 ? dst.rect.y + dst.rect.h : dstMidY;
      const dGutterX = dst.squadIndex === -1 ? dstCx : gutterX(dst, dstSide, idx);

      if (src.squadIndex === -1) {
        d = `M ${sx} ${sy} L ${sx} ${corridorY} L ${dGutterX} ${corridorY} L ${dGutterX} ${dy} L ${dx} ${dy}`;
        candX = Math.round((sx + dGutterX) / 2);
      } else if (dst.squadIndex === -1) {
        d = `M ${sx} ${sy} L ${sGutterX} ${sy} L ${sGutterX} ${corridorY} L ${dx} ${corridorY} L ${dx} ${dy}`;
        candX = Math.round((sGutterX + dx) / 2);
      } else {
        d = `M ${sx} ${sy} L ${sGutterX} ${sy} L ${sGutterX} ${corridorY} L ${dGutterX} ${corridorY} L ${dGutterX} ${dy} L ${dx} ${dy}`;
        candX = Math.round((sGutterX + dGutterX) / 2);
      }
      candY = corridorY;
    }

    const label = rel.label?.trim() || undefined;
    const labelW = label ? estimateLabelWidth(label) : 0;
    const labelH = 20;
    let finalX = candX;
    let finalY = candY;
    let labelPlaced = false;

    if (label) {
      // Nudge label along safe offsets until clear of all cards & previously placed pills.
      const offsets: Array<[number, number]> = [
        [0, 0],
        [0, -22],
        [0, 22],
        [labelW * 0.65, 0],
        [-labelW * 0.65, 0],
        [labelW * 0.65, -22],
        [-labelW * 0.65, 22],
        [0, -42],
        [0, 42],
      ];
      for (const [ox, oy] of offsets) {
        const tx = Math.max(labelW / 2 + 8, Math.min(layout.width - labelW / 2 - 8, Math.round(candX + ox)));
        const ty = Math.max(labelH / 2 + 6, Math.min(layout.height - labelH / 2 - 6, Math.round(candY + oy)));
        const box: Rect = { x: tx - labelW / 2, y: ty - labelH / 2, w: labelW, h: labelH };
        const hitsCard = cardRects.some((cr) => rectsOverlap(box, cr, 3));
        const hitsLabel = placedLabels.some((pr) => rectsOverlap(box, pr, 4));
        if (!hitsCard && !hitsLabel) {
          finalX = tx;
          finalY = ty;
          placedLabels.push(box);
          labelPlaced = true;
          break;
        }
      }
    }

    paths.push({
      id: `spot-${rel.from}-${rel.to}-${rel.kind}-${idx}`,
      relation: rel,
      kind: rel.kind,
      d,
      label: labelPlaced ? label : undefined,
      labelX: finalX,
      labelY: finalY,
      labelW,
    });
  });

  return paths;
}

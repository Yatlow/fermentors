import type { Fermentor } from "../../App";
import type { SpecChart } from "../getAndPost/getSpecsFromFb";
import { isCarbonationOutOfRange, isPressureOutOfRange } from "../cellering/calculateCelleringRecomendations";

export type TankQualityFilter = "all" | "carb" | "pressure" | "either";

function numeric(value: unknown): number | null {
    if (value == null || String(value).trim() === "") return null;
    const parsed = Number(String(value).replace(",", "."));
    return Number.isFinite(parsed) ? parsed : null;
}

/** Match the existing stage-specific specs, not today's recommendation queue.
 * Zero pressure in an open warm fermentation is intentional; cold pressure
 * has no universal style target (it is adjusted in response to carbonation).
 */
export function tankQualityIssues(tank: Fermentor, specs: SpecChart | null) {
    if (!specs || Number(tank.tankNumber) <= 1 || Number(tank.action) !== 1) {
        return { carb: false, pressure: false };
    }
    const carb = numeric(tank.currentData?.carbonation);
    const pressure = numeric(tank.currentData?.pressure);
    return {
        carb: tank.stage?.name === "קר" && carb !== null &&
            isCarbonationOutOfRange(carb, tank.beerStyle ?? "", specs).outOfSpec,
        pressure: tank.stage?.name === "בתסיסה" && pressure !== null && pressure > 0 &&
            !isPressureOutOfRange(pressure, tank.beerStyle ?? null, specs).onSpec,
    };
}

export function matchesTankQuality(tank: Fermentor, specs: SpecChart | null, filter: TankQualityFilter): boolean {
    if (filter === "all") return true;
    const issues = tankQualityIssues(tank, specs);
    return filter === "either" ? issues.carb || issues.pressure : issues[filter];
}

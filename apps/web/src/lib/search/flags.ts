// Pictures, because Windows has no flag emoji: it shows the letters of the country.
import { BG, BR, CN, CZ, DE, DK, ES, FI, FR, GR, HK, HR, HU, ID, IL, IN, IR, IT, JP, KR, MX, NL, NO, PL, PT, RO, RS, RU, SA, SE, SK, TH, TR, UA, US, VN } from "country-flag-icons/string/3x2";

const FLAGS: Record<string, string> = { BG, BR, CN, CZ, DE, DK, ES, FI, FR, GR, HK, HR, HU, ID, IL, IN, IR, IT, JP, KR, MX, NL, NO, PL, PT, RO, RS, RU, SA, SE, SK, TH, TR, UA, US, VN };

/** The address of the flag of a country, 3 to 2; undefined for one no language of a title needs. */
export function flagUrl(country: string): string | undefined {
	const svg = FLAGS[country];
	return svg && `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

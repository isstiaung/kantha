import logo from "@/assets/logo.svg";
import logoSmall from "@/assets/logo-small.svg";

/** The app's logo. It always stands beside the app's name, so it says nothing to a screen reader. */
export function Logo({ size }: { size: number }) {
  // the three rings of stitch blur together when small
  return <img src={size <= 48 ? logoSmall : logo} width={size} height={size} alt="" draggable={false} className="shrink-0" />;
}

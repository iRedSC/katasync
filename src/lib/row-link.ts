import {
	type NavigateOptions,
	type RegisteredRouter,
	useRouter,
} from "@tanstack/react-router";
import {
	type KeyboardEvent,
	type MouseEvent,
	useCallback,
	useEffect,
	useRef,
} from "react";

type To<TTo extends string> = NavigateOptions<RegisteredRouter, string, TTo>;

const CONTROL =
	"a, button, input, select, textarea, label, [role=button], [role=link], [role=menuitem]";

// A control inside the row (a button, a link) acts for itself, so the row
// ignores what starts in one. Its own link or button is the keyboard path.
function fromControl(e: MouseEvent | KeyboardEvent) {
	const control =
		e.target instanceof Element ? e.target.closest(CONTROL) : null;
	return control !== null && control !== e.currentTarget;
}

// Table rows and tiles that open a page, behaving like links: the page's
// data starts loading as the click begins, and
// ⌘-click or a middle click opens it in a new tab. One destination drives
// both, so what's preloaded is always what's opened.
//
//   const { link } = useRowLink();
//   <tr {...link({ to: "/orders/$id", params: { id } })}>
export function useRowLink() {
	const router = useRouter();
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);

	// Loads the page into the router's cache without going there. A failure
	// is left for the real navigation to show.
	const load = useCallback(
		<TTo extends string>(to: To<TTo>) => {
			router.preloadRoute(to as To<string>).catch(() => {});
		},
		[router],
	);
	// Like Link, wait a beat so sweeping the pointer (or holding j) across a
	// list doesn't load every row it passes. A newer target replaces it.
	const preload = useCallback(
		<TTo extends string>(to: To<TTo>) => {
			clearTimeout(timer.current);
			timer.current = setTimeout(
				() => load(to),
				router.options.defaultPreloadDelay ?? 50,
			);
		},
		[router, load],
	);

	const link = useCallback(
		<TTo extends string>(to: To<TTo>) => {
			const newTab = () =>
				window.open(router.buildLocation(to as To<string>).href, "_blank");
			const open = (e: MouseEvent | KeyboardEvent) => {
				if (fromControl(e)) return;
				if (e.metaKey || e.ctrlKey || e.shiftKey) newTab();
				else void router.navigate(to as To<string>);
			};
			return {
				onClick: open,
				onKeyDown: (e: KeyboardEvent) => e.key === "Enter" && open(e),
				onAuxClick: (e: MouseEvent) => {
					if (e.button !== 1 || fromControl(e)) return;
					e.preventDefault();
					newTab();
				},
				// Loading starts as the button or finger goes down, about a tenth
				// of a second before the click. Hover doesn't load: a pointer
				// crossing a list opened every row's page (an order's is several
				// whole-table reads) for the few that are clicked.
				onMouseDown: (e: MouseEvent) => {
					if (e.button === 0 && !fromControl(e)) load(to);
				},
				onTouchStart: () => load(to),
			};
		},
		[router, load],
	);

	return { link, preload, load };
}

export type RowLinkProps = ReturnType<ReturnType<typeof useRowLink>["link"]>;

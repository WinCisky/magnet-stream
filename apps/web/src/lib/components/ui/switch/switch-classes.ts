// The look of a switch, shared by `Switch` and the dropdown menu's switch
// rows (`DropdownMenuSwitchItem`), so the two cannot drift apart. The track
// needs `data-size` and `data-state`; the thumb needs `data-state`, inside a
// track that carries these classes (the `group/switch` below).
export const switchTrackClass =
	"data-checked:bg-primary data-unchecked:bg-input dark:data-unchecked:bg-input/80 shrink-0 rounded-full border border-transparent shadow-xs data-[size=default]:h-[18.4px] data-[size=default]:w-[32px] data-[size=sm]:h-[14px] data-[size=sm]:w-[24px] group/switch relative inline-flex items-center transition-all";

export const switchThumbClass =
	"bg-background dark:data-unchecked:bg-foreground dark:data-checked:bg-primary-foreground rounded-full group-data-[size=default]/switch:size-4 group-data-[size=sm]/switch:size-3 group-data-[size=default]/switch:data-checked:translate-x-[calc(100%_-_2px)] group-data-[size=sm]/switch:data-checked:translate-x-[calc(100%_-_2px)] group-data-[size=default]/switch:data-unchecked:translate-x-0 group-data-[size=sm]/switch:data-unchecked:translate-x-0 pointer-events-none block ring-0 transition-transform rtl:data-[state=checked]:translate-x-[calc(-100%)]";

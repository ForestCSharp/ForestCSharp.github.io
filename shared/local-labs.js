(function load_local_labs()
{
	"use strict";

	const k_max_lab_columns = 3;
	const loopback_hosts = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
	if (!loopback_hosts.has(window.location.hostname))
	{
		return;
	}

	function read_lab(entry)
	{
		if (!entry || typeof entry !== "object")
		{
			return undefined;
		}

		const fields = ["title", "kicker", "summary", "url", "displayNumber"];
		if (fields.some((field) => typeof entry[field] !== "string" || !entry[field].trim()))
		{
			return undefined;
		}

		const url = new URL(entry.url, window.location.origin);
		if (url.origin !== window.location.origin || !url.pathname.startsWith("/lab/"))
		{
			return undefined;
		}

		return {
			title: entry.title.trim(),
			kicker: entry.kicker.trim(),
			summary: entry.summary.trim(),
			url: `${url.pathname}${url.search}${url.hash}`,
			display_number: entry.displayNumber.trim()
		};
	}

	function create_card(lab)
	{
		const card = document.createElement("a");
		card.className = "post-card";
		card.dataset.number = lab.display_number;
		card.href = lab.url;

		const kicker = document.createElement("span");
		kicker.className = "post-card-kicker";
		kicker.textContent = lab.kicker;

		const copy = document.createElement("span");
		const title = document.createElement("span");
		title.className = "post-card-title";
		title.textContent = lab.title;
		const summary = document.createElement("span");
		summary.className = "post-card-meta";
		summary.textContent = lab.summary;
		copy.append(title, summary);

		card.append(kicker, copy);
		return card;
	}

	function render_local_labs()
	{
		const section = document.querySelector("#local-labs");
		const grid = section?.querySelector("[data-local-lab-grid]");
		if (!section || !grid)
		{
			return;
		}

		fetch("/lab/labs.json", { cache: "no-store" })
			.then((response) =>
			{
				if (!response.ok)
				{
					throw new Error(`Lab manifest request failed with ${response.status}.`);
				}
				return response.json();
			})
			.then((entries) =>
			{
				if (!Array.isArray(entries))
				{
					return;
				}

				const labs = entries.map(read_lab).filter(Boolean);
				if (!labs.length)
				{
					return;
				}

				grid.style.setProperty("--local-lab-columns", Math.min(labs.length, k_max_lab_columns));
				grid.replaceChildren(...labs.map(create_card));
				section.hidden = false;
			})
			.catch(() =>
			{
				section.hidden = true;
			});
	}

	const options = window.markdeepOptions || {};
	const previous_on_load = options.onLoad;
	options.onLoad = function show_local_labs()
	{
		if (typeof previous_on_load === "function")
		{
			previous_on_load();
		}

		render_local_labs();
	};
	window.markdeepOptions = options;
})();

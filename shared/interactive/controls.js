function format_value(value, digits, unit)
{
	return `${Number(value).toFixed(digits)}${unit}`;
}

export function create_range_control(container, options)
{
	const field = document.createElement("label");
	field.className = "cg-demo__field";

	const heading = document.createElement("span");
	heading.className = "cg-demo__field-heading";

	const name = document.createElement("span");
	name.textContent = options.label;

	const output = document.createElement("output");
	output.className = "cg-demo__value";

	const input = document.createElement("input");
	input.type = "range";
	input.min = String(options.min);
	input.max = String(options.max);
	input.step = String(options.step);
	input.value = String(options.value);
	input.setAttribute("aria-label", options.label);

	heading.append(name, output);
	field.append(heading, input);
	container.append(field);

	const digits = options.digits ?? 1;
	const unit = options.unit ?? "";

	function set_value(value, notify = false)
	{
		const clamped = Math.min(options.max, Math.max(options.min, Number(value)));
		input.value = String(clamped);
		output.value = format_value(clamped, digits, unit);
		output.textContent = output.value;

		if (notify)
		{
			options.on_input(clamped);
		}
	}

	input.addEventListener("input", () => set_value(input.value, true));
	set_value(options.value);

	return {
		input,
		get_value: () => Number(input.value),
		set_value
	};
}

export function create_button(container, label, on_click)
{
	const button = document.createElement("button");
	button.type = "button";
	button.className = "cg-demo__button";
	button.textContent = label;
	button.addEventListener("click", on_click);
	container.append(button);
	return button;
}

export function create_select_control(container, options)
{
	const field = document.createElement("label");
	field.className = "cg-demo__field";

	const heading = document.createElement("span");
	heading.className = "cg-demo__field-heading";
	heading.textContent = options.label;

	const select = document.createElement("select");
	select.setAttribute("aria-label", options.label);

	for (const choice of options.choices)
	{
		const option = document.createElement("option");
		option.value = choice.value;
		option.textContent = choice.label;
		select.append(option);
	}

	function set_value(value, notify = false)
	{
		select.value = value;
		if (notify)
		{
			options.on_change(select.value);
		}
	}

	select.addEventListener("change", () => set_value(select.value, true));
	field.append(heading, select);
	container.append(field);
	set_value(options.value);

	return {
		select,
		get_value: () => select.value,
		set_value
	};
}

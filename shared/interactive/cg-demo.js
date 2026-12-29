import { load_demo } from "./demo-registry.js?v=20261229a";
import { get_runtime } from "./runtime.js?v=20261229a";
import { k_background_css_color } from "./scene-tools.js?v=20261229a";

const initialize_observer = new IntersectionObserver((entries) =>
{
	for (const entry of entries)
	{
		if (entry.isIntersecting)
		{
			entry.target.initialize();
			initialize_observer.unobserve(entry.target);
		}
	}
}, { rootMargin: "320px" });

const visibility_observer = new IntersectionObserver((entries) =>
{
	for (const entry of entries)
	{
		entry.target.set_visible(entry.isIntersecting);
	}
});

class CGDemoElement extends HTMLElement
{
	constructor()
	{
		super();
		this.m_runtime = undefined;
		this.m_demo = undefined;
		this.is_dirty = true;
		this.is_visible = false;
		this.is_animating = false;
		this.m_has_initialized = false;
		this.m_has_failed = false;
	}

	connectedCallback()
	{
		if (this.m_surface)
		{
			return;
		}

		const aspect = this.getAttribute("aspect") || "16:10";
		const [aspect_width, aspect_height] = aspect.split(":").map(Number);
		if (aspect_width > 0 && aspect_height > 0)
		{
			this.style.setProperty("--cg-demo-aspect", `${aspect_width} / ${aspect_height}`);
		}

		this.m_surface = document.createElement("div");
		this.m_surface.className = "cg-demo__surface";

		this.m_fallback = this.querySelector("[data-fallback]");
		if (this.m_fallback)
		{
			this.m_fallback.classList.add("cg-demo__fallback");
			this.m_surface.append(this.m_fallback);
		}

		this.m_canvas = document.createElement("canvas");
		this.m_canvas.className = "cg-demo__canvas";
		this.m_canvas.tabIndex = 0;
		this.m_canvas.setAttribute("aria-label", this.getAttribute("aria-label") || "Interactive 3D demonstration");

		this.m_overlay = document.createElement("div");
		this.m_overlay.className = "cg-demo__overlay";
		this.m_overlay.setAttribute("aria-hidden", "true");

		this.m_status = document.createElement("div");
		this.m_status.className = "cg-demo__status";
		this.m_status.setAttribute("role", "status");
		this.m_status.textContent = "Loading interactive demonstration…";

		this.m_controls = document.createElement("div");
		this.m_controls.className = "cg-demo__controls";
		this.m_controls.setAttribute("aria-label", "Demonstration controls");

		this.m_surface.append(this.m_canvas, this.m_overlay, this.m_status);
		this.append(this.m_surface, this.m_controls);

		this.m_resize_observer = new ResizeObserver(() =>
		{
			if (this.m_demo)
			{
				this.m_demo.resize(this.get_render_size());
			}
			this.invalidate();
		});
		this.m_resize_observer.observe(this.m_surface);

		initialize_observer.observe(this);
		visibility_observer.observe(this);
	}

	disconnectedCallback()
	{
		initialize_observer.unobserve(this);
		visibility_observer.unobserve(this);
		this.m_resize_observer?.disconnect();
		this.m_demo?.dispose();
		this.m_runtime?.unregister(this);
	}

	async initialize()
	{
		if (this.m_has_initialized || this.m_has_failed)
		{
			return;
		}

		this.m_has_initialized = true;

		try
		{
			this.m_runtime = get_runtime();
			const module = await load_demo(this.getAttribute("demo"));
			this.m_demo = await module.create_demo({
				host: this,
				canvas: this.m_canvas,
				overlay: this.m_overlay,
				controls: this.m_controls,
				invalidate: () => this.invalidate(),
				set_animating: (is_animating) =>
				{
					this.is_animating = Boolean(is_animating);
					this.invalidate();
				}
			});
			this.m_demo.resize(this.get_render_size());
			this.m_runtime.register(this);
		}
		catch (error)
		{
			this.fail(error);
		}
	}

	set_visible(is_visible)
	{
		this.is_visible = is_visible;
		if (is_visible)
		{
			this.invalidate();
		}
	}

	invalidate()
	{
		this.is_dirty = true;
		this.m_runtime?.invalidate(this);
	}

	get_render_size()
	{
		const bounds = this.m_surface?.getBoundingClientRect();
		return bounds ? { width: bounds.width, height: bounds.height } : { width: 0, height: 0 };
	}

	render(frame)
	{
		this.m_demo.render(frame);
	}

	copy_frame(source, width, height)
	{
		if (this.m_canvas.width !== width || this.m_canvas.height !== height)
		{
			this.m_canvas.width = width;
			this.m_canvas.height = height;
		}

		const context = this.m_canvas.getContext("2d");
		context.clearRect(0, 0, width, height);
		context.drawImage(source, 0, 0, width, height);
		context.globalCompositeOperation = "destination-over";
		context.fillStyle = k_background_css_color;
		context.fillRect(0, 0, width, height);
		context.globalCompositeOperation = "source-over";

		if (!this.hasAttribute("ready"))
		{
			this.setAttribute("ready", "");
			this.m_status.hidden = true;
		}
	}

	handle_render_error(error)
	{
		this.fail(error);
	}

	fail(error)
	{
		this.m_has_failed = true;
		this.m_runtime?.unregister(this);
		this.m_demo?.dispose();
		this.m_controls.hidden = true;
		this.setAttribute("failed", "");
		this.m_status.hidden = false;
		const is_local = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(window.location.hostname);
		this.m_status.textContent = is_local && error instanceof Error
			? `Interactive 3D failed: ${error.message}`
			: "Interactive 3D is unavailable. The static figure is shown instead.";
		console.error("Unable to initialize interactive demo", error);
	}
}

if (!customElements.get("cg-demo"))
{
	customElements.define("cg-demo", CGDemoElement);
}

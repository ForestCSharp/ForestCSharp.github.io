import * as THREE from "three";
import { k_background_color } from "./scene-tools.js?v=20261229a";

const k_context_attributes = {
	alpha: true,
	antialias: true,
	depth: true,
	powerPreference: "high-performance"
};

const k_max_delta_seconds = 0.05;
const k_max_pixel_ratio = 2;
const k_milliseconds_per_second = 1000;

class SharedRenderRuntime
{
	constructor()
	{
		this.m_canvas = document.createElement("canvas");
		this.m_canvas.setAttribute("aria-hidden", "true");
		this.m_canvas.className = "cg-demo__shared-canvas";

		const context = this.m_canvas.getContext("webgl2", k_context_attributes);
		if (!context)
		{
			throw new Error("WebGL2 is not available in this browser.");
		}

		this.m_renderer = new THREE.WebGLRenderer({
			canvas: this.m_canvas,
			context,
			alpha: true,
			antialias: true
		});
		this.m_renderer.setPixelRatio(1);
		this.m_renderer.outputColorSpace = THREE.SRGBColorSpace;
		this.m_clients = new Set();
		this.m_is_frame_pending = false;
		this.m_last_time_milliseconds = undefined;
		this.m_reduced_motion = window.matchMedia("(prefers-reduced-motion: reduce)");

		document.addEventListener("visibilitychange", () =>
		{
			this.m_last_time_milliseconds = undefined;
			if (!document.hidden)
			{
				this.m_clients.forEach((client) => client.invalidate());
			}
		});

		this.m_reduced_motion.addEventListener("change", () =>
		{
			this.m_clients.forEach((client) => client.invalidate());
		});
	}

	register(client)
	{
		this.m_clients.add(client);
		this.invalidate(client);
	}

	unregister(client)
	{
		this.m_clients.delete(client);
	}

	invalidate(client)
	{
		client.is_dirty = true;
		this.request_frame();
	}

	request_frame()
	{
		if (this.m_is_frame_pending || document.hidden)
		{
			return;
		}

		this.m_is_frame_pending = true;
		requestAnimationFrame((time_milliseconds) => this.render_frame(time_milliseconds));
	}

	render_frame(time_milliseconds)
	{
		this.m_is_frame_pending = false;
		const delta_seconds = this.m_last_time_milliseconds === undefined ? 0 : Math.min((time_milliseconds - this.m_last_time_milliseconds) / k_milliseconds_per_second, k_max_delta_seconds);
		this.m_last_time_milliseconds = time_milliseconds;
		let needs_another_frame = false;

		for (const client of this.m_clients)
		{
			const can_animate = client.is_animating && !this.m_reduced_motion.matches;
			if (!client.is_visible || (!client.is_dirty && !can_animate))
			{
				continue;
			}

			client.is_dirty = false;

			try
			{
				this.render_client(client, time_milliseconds / k_milliseconds_per_second, delta_seconds);
			}
			catch (error)
			{
				client.handle_render_error(error);
			}

			needs_another_frame ||= can_animate && client.is_visible;
		}

		if (needs_another_frame)
		{
			this.request_frame();
		}
		else
		{
			this.m_last_time_milliseconds = undefined;
		}
	}

	render_client(client, time_seconds, delta_seconds)
	{
		const size = client.get_render_size();
		if (!size || size.width < 1 || size.height < 1)
		{
			return;
		}

		const pixel_ratio = Math.min(window.devicePixelRatio || 1, k_max_pixel_ratio);
		const width = Math.max(1, Math.round(size.width));
		const height = Math.max(1, Math.round(size.height));
		const desired_buffer_width = Math.max(1, Math.round(width * pixel_ratio));
		const desired_buffer_height = Math.max(1, Math.round(height * pixel_ratio));
		this.m_renderer.setPixelRatio(1);
		this.m_renderer.setSize(desired_buffer_width, desired_buffer_height, false);
		const buffer_width = this.m_canvas.width;
		const buffer_height = this.m_canvas.height;
		this.m_renderer.setViewport(0, 0, buffer_width, buffer_height);
		this.m_renderer.setScissorTest(false);
		this.m_renderer.autoClear = true;
		this.m_renderer.setClearColor(k_background_color, 1);

		client.render({
			renderer: this.m_renderer,
			width,
			height,
			buffer_width,
			buffer_height,
			pixel_ratio,
			time_seconds,
			delta_seconds
		});

		client.copy_frame(this.m_canvas, buffer_width, buffer_height);
	}
}

let runtime;

export function get_runtime()
{
	if (!runtime)
	{
		runtime = new SharedRenderRuntime();
	}
	return runtime;
}

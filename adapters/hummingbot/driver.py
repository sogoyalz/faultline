"""Runs Hummingbot's Gemini connector against a Faultline exchange.

Hummingbot's interactive client is not needed to exercise its exchange code: this
driver runs the real GeminiExchange connector on Hummingbot's own clock, with a
minimal strategy loop like a typical Hummingbot script. Each second, if it holds
no position and has no order in flight, it buys 0.001 BTC with a limit order at
the best ask. The position it reports is the sum of the fills Hummingbot itself
emitted as OrderFilled events.

Only the connector's two URL constants are changed, to point at Faultline. No
order handling, retry, or reconciliation code is modified.

A small local HTTP API lets the Faultline adapter observe and stop the bot:
  GET  /health  readiness and connector status
  GET  /state   fills Hummingbot reported, orders in flight, failures
  POST /stop    stop placing new orders
"""

import argparse
import asyncio
import contextlib
import logging
import signal
from decimal import Decimal

from aiohttp import web

PAIR = "BTC-USD"
AMOUNT = Decimal("0.001")


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--rest", required=True)
    parser.add_argument("--ws", required=True)
    parser.add_argument("--key", required=True)
    parser.add_argument("--secret", required=True)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument(
        "--first-order-delay",
        type=float,
        default=0.0,
        help="seconds to wait after the connector is ready before trading",
    )
    return parser.parse_args()


async def run(args):
    import hummingbot.connector.exchange.gemini.gemini_constants as constants

    constants.REST_URL = args.rest
    constants.WSS_URL = args.ws

    from hummingbot.connector.exchange.gemini.gemini_exchange import GeminiExchange
    from hummingbot.core.clock import Clock
    from hummingbot.core.clock_mode import ClockMode
    from hummingbot.core.data_type.common import OrderType
    from hummingbot.core.event.event_forwarder import SourceInfoEventForwarder
    from hummingbot.core.event.events import MarketEvent

    connector = GeminiExchange(
        gemini_api_key=args.key,
        gemini_api_secret=args.secret,
        trading_pairs=[PAIR],
        trading_required=True,
    )
    state = {"ready": False, "stopped": False, "fills": [], "failures": [], "orders": []}

    def on_fill(_tag, _market, event):
        state["fills"].append({
            "order_id": event.order_id,
            "exchange_trade_id": str(event.exchange_trade_id),
            "side": event.trade_type.name.lower(),
            "amount": str(event.amount),
            "price": str(event.price),
        })

    def on_failure(_tag, _market, event):
        state["failures"].append({"order_id": event.order_id})

    # Forwarders are held strongly here; listeners are weak references.
    forwarders = [SourceInfoEventForwarder(on_fill), SourceInfoEventForwarder(on_failure)]
    connector.add_listener(MarketEvent.OrderFilled, forwarders[0])
    connector.add_listener(MarketEvent.OrderFailure, forwarders[1])

    def held() -> Decimal:
        total = Decimal(0)
        for fill in state["fills"]:
            amount = Decimal(fill["amount"])
            total += amount if fill["side"] == "buy" else -amount
        return total

    async def strategy():
        while not connector.ready:
            await asyncio.sleep(0.25)
        state["ready"] = True
        logging.info("Connector ready")
        await asyncio.sleep(args.first_order_delay)
        while True:
            if not state["stopped"] and held() <= 0 and not connector.in_flight_orders:
                price = connector.get_price(PAIR, True)
                order_id = connector.buy(PAIR, AMOUNT, OrderType.LIMIT, price)
                state["orders"].append(order_id)
                logging.info("Placed %s at %s", order_id, price)
            await asyncio.sleep(1)

    async def health(_request):
        return web.json_response({
            "ready": state["ready"],
            "status": {k: bool(v) for k, v in connector.status_dict.items()},
        })

    async def snapshot(_request):
        return web.json_response({
            "fills": state["fills"],
            "failures": state["failures"],
            "orders": state["orders"],
            "in_flight": len(connector.in_flight_orders),
        })

    async def stop_entries(_request):
        state["stopped"] = True
        return web.json_response({"stopped": True})

    app = web.Application()
    app.add_routes([
        web.get("/health", health),
        web.get("/state", snapshot),
        web.post("/stop", stop_entries),
    ])
    runner = web.AppRunner(app)
    await runner.setup()
    await web.TCPSite(runner, "127.0.0.1", args.port).start()

    clock = Clock(ClockMode.REALTIME, tick_size=1.0)
    clock.add_iterator(connector)
    done = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, done.set)
    with clock as running:
        clock_task = asyncio.ensure_future(running.run())
        strategy_task = asyncio.ensure_future(strategy())
        await done.wait()
        for task in (strategy_task, clock_task):
            task.cancel()
            # Hummingbot's clock raises while unwinding a cancelled run.
            with contextlib.suppress(BaseException):
                await task
    await connector.stop_network()
    await runner.cleanup()


def main():
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(name)s %(levelname)s %(message)s",
    )
    asyncio.run(run(parse_args()))


if __name__ == "__main__":
    main()

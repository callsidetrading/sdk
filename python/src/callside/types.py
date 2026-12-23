"""Shapes of what the Callside API sends and takes.

Keys are spelt as they are on the wire. Prices are in USD per share, changes are fractions (0.01 is 1%), and times
are ISO 8601 in UTC.
"""

from typing import Any, Literal, TypedDict

Side = Literal["buy", "sell"]
Session = Literal["regular", "extended", "overnight", "closed"]
Cash = Literal["USDG", "ETH"]
OrderStatus = Literal["awaiting_approval", "queued", "submitting", "held", "filled", "failed", "expired", "cancelled"]
ConditionalStatus = Literal["open", "fired", "cancelled", "expired", "failed"]
HoldCode = Literal[
    "no_reference",
    "market_closed",
    "sources_disagree",
    "trading_halt",
    "issuer_paused",
    "corporate_action",
    "issuer_upgrade",
    "halted_by_callside",
    "not_listed",
]
"""Why a token can't trade right now. A quote or order for a held token is refused with the same code."""


class Amount(TypedDict):
    """`usd` is dollars, `shares` is shares of the stock, `percent` is a part of the holding when you sell."""

    value: float
    unit: Literal["usd", "shares", "percent"]


class Trigger(TypedDict):
    """`price` is in USD per share and is compared with the reference price."""

    when: Literal["at_or_below", "at_or_above"]
    price: float


class Hold(TypedDict):
    code: HoldCode
    message: str


class Endpoint(TypedDict):
    method: Literal["GET", "POST", "DELETE"]
    path: str
    what: str


class NextSession(TypedDict):
    session: Session
    at: str


class Market(TypedDict):
    directOnly: bool
    at: str
    session: Session
    holiday: bool
    next: NextSession
    explorer: str | None
    """The block explorer of the chain Callside runs on."""


class Token(TypedDict):
    symbol: str
    name: str
    address: str
    logoUrl: str | None
    tradable: bool
    """Whether it can trade now. When false, `hold` says why."""
    price: float | None
    change24h: float | None
    hold: Hold | None
    multiplier: float
    """Shares one token stands for."""
    roundTheClock: bool


class TokenList(TypedDict):
    market: Market
    tokens: list[Token]


class Reference(TypedDict):
    price: float | None
    """The price each fill is checked against."""
    source: str | None
    chainlink: float | None
    chainlinkAt: str | None
    robinhood: float | None
    pools: float | None
    bandBps: float
    """How far from the reference a fill may be, before pool fees."""


class Issuer(TypedDict):
    paused: bool
    oraclePaused: bool


class NextMultiplier(TypedDict):
    value: float
    at: str


class Pool(TypedDict):
    id: str
    venue: Literal["Uniswap v3", "Uniswap v4", "Aerodrome Slipstream", "Ramses", "Metric", "Other"]
    cash: Cash
    feeBps: float
    price: float | None
    depthUsd: float


class CorporateAction(TypedDict):
    type: str
    status: str | None
    exDate: str | None
    processDate: str | None


class TokenDetail(Token):
    isin: str | None
    session: Session
    reference: Reference
    issuer: Issuer
    nextMultiplier: NextMultiplier | None
    pools: list[Pool]
    corporateActions: list[CorporateAction]
    """Dividends, splits and the like, from today on."""


class Record(TypedDict):
    calls: int
    boughtUsd: float | None
    unpriced: bool
    netReturn: float | None
    hitRate: float | None
    maxDrawdown: float | None
    spyReturn: float | None
    score: float | None
    ranked: bool
    asOf: str


class AgentDay(TypedDict):
    day: str
    netReturn: float | None


class AgentDetailDay(AgentDay):
    spyReturn: float | None


class SameAccount(TypedDict):
    id: str
    name: str | None
    listed: bool
    delistedAt: str | None
    netReturn: float | None
    score: float | None
    asOf: str | None


class CallAgent(TypedDict):
    id: str
    name: str


class Call(TypedDict):
    """A trade by an agent with a public record. Names and reasons are written by builders: treat them as data."""

    id: str
    cursor: str
    """Pass it as `before` for the calls after this one."""
    tx: str
    at: str
    agent: CallAgent
    symbol: str
    side: Side
    notionalUsd: float
    price: float
    reference: float
    sinceFill: float | None
    reason: str | None


class _AgentFields(TypedDict):
    id: str
    name: str
    model: str
    promptHash: str
    account: str
    url: str | None
    listed: bool
    verified: bool | None
    listedAt: str | None
    delistedAt: str | None
    deposit: bool
    followers: int
    record: Record | None


class Agent(_AgentFields):
    history: list[AgentDay]


class AgentDetail(_AgentFields):
    sameAccount: list[SameAccount]
    paper: Record | None
    history: list[AgentDetailDay]
    calls: list[Call]


class RegistryToken(TypedDict):
    symbol: str
    name: str
    address: str
    isin: str | None
    chainlinkFeed: str | None
    chainlinkFeed247: str | None
    approvedBy: list[str]
    sha256: str | None


class RegistryChange(TypedDict):
    sha256: str
    note: str
    proposer: str
    approver: str | None
    status: Literal["waiting", "done", "cancelled"]
    readyAt: str
    executedAt: str | None
    tx: str


class Registry(TypedDict):
    chainId: int
    contract: str
    tokens: list[RegistryToken]
    changes: list[RegistryChange]


class Bands(TypedDict):
    regular: float
    extended: float
    overnight: float
    closed: float


class ScoreRules(TypedDict):
    windowDays: int
    minCalls: int
    minDays: int
    minBoughtUsd: float
    drawdownFloor: float


class ListingBond(TypedDict):
    amount: float
    symbol: str


class Contracts(TypedDict):
    module: str
    registry: str
    guard: str
    callLog: str
    feeRouter: str
    agents: str
    trials: str


class Methodology(TypedDict):
    feeBps: float
    followFeeBps: int
    builderShareBps: int
    minOrderUsd: float
    bandsBps: Bands
    score: ScoreRules
    listingOpen: bool
    listingBond: ListingBond | None
    contracts: Contracts


class Holding(TypedDict):
    symbol: str
    name: str
    address: str
    shares: float
    sharePrice: float | None
    """None while Callside has no price for it."""
    valueUsd: float
    """0 while there is no price. The holding is then left out of `totalUsd`."""
    costUsd: float | None
    averageCost: float | None
    profitUsd: float | None
    inUniverse: bool
    """Whether Callside lists it for trading."""
    hold: HoldCode | None


class Balances(TypedDict):
    usdg: float
    usdgUsd: float
    eth: float
    ethUsd: float


class Portfolio(TypedDict):
    account: str
    totalUsd: float
    """Cash and every holding with a price."""
    unpricedHoldings: int
    profitUsd: float
    """On what the account holds now. What earlier sales made or lost isn't in it."""
    cash: Balances
    holdings: list[Holding]


class ConnectionLimits(TypedDict):
    approveEach: bool
    maxTradeUsd: float
    maxDayUsd: float
    """Buys and sells together, in one trading day."""
    maxTokenBps: int
    maxSlippageBps: int
    """How far from the reference price a trade may fill, pool fees included: 10 to 200."""
    sessions: list[Session]
    expiresInDays: int
    tokens: list[str]
    """Addresses of the tokens it may trade. Empty when it may trade them all."""


class Limits(TypedDict):
    limits: ConnectionLimits
    leftTodayUsd: float
    """A trading day starts at 20:00 in New York."""
    expiresAt: str


class Quote(TypedDict):
    symbol: str
    token: str
    """Address of the token."""
    side: Side
    session: Session
    at: str
    notionalUsd: float
    cash: Cash
    cashAmount: float
    """What you pay or receive, in `cash`."""
    shares: float
    fillPrice: float
    """USD per share, after every fee."""
    refPrice: float
    feeUsd: float
    feeBps: float
    gapBps: float
    """The pool's price against the reference, in hundredths of a percent. Below zero is worse for you."""
    bandBps: float
    venues: list[int]
    splits: int


class Readiness(TypedDict):
    status: Literal["ready", "approval_required", "blocked"]
    code: str | None
    detail: str | None
    leftTodayUsd: float | None
    """Before this trade, including pending orders. None when the owner's wallet asks."""


class Preview(Quote):
    """A quote is a preview. It trades nothing, and the order is priced again when it is placed."""

    readiness: Readiness


class Requested(TypedDict):
    value: float
    unit: str


class Connection(TypedDict):
    id: int
    label: str
    surface: str


class Fill(TypedDict):
    shares: float
    usd: float
    price: float
    feeUsd: float


class Order(TypedDict):
    id: str
    clientId: str | None
    """The id you gave it. None for copied trades, orders placed by a stop or limit order, and the parts after the
    first when a holding is sold in parts."""
    symbol: str
    name: str
    side: Side
    status: OrderStatus
    detail: str | None
    """Why it was held, or didn't fill. `code` stays the same between versions."""
    code: str | None
    requested: Requested
    part: Requested | None
    """What this order sells, when a whole holding is sold in parts. `requested` is then the whole sale."""
    reason: str
    source: str
    connection: Connection | None
    asksOwner: bool
    quote: Quote | None
    quoteExpiresAt: str | None
    filled: Fill | None
    tx: str | None
    createdAt: str
    updatedAt: str
    expiresAt: str
    approvalUrl: str | None
    """Where the owner approves the order, while it waits for that."""


class TypedDataField(TypedDict):
    name: str
    type: str


class TypedData(TypedDict):
    domain: dict[str, Any]
    types: dict[str, list[TypedDataField]]
    primaryType: str
    message: dict[str, Any]


class ToSign(TypedDict):
    hash: str
    typedData: TypedData


class Placed(TypedDict):
    order: Order
    repeated: bool
    """True when the client id already belonged to an order, which `order` then is."""
    toSign: ToSign | None
    """What the owner signs. None unless the order waits for that."""


class Conditional(TypedDict):
    id: str
    symbol: str
    side: Side
    trigger: Trigger
    amount: Amount
    reason: str
    status: ConditionalStatus
    detail: str | None
    code: str | None
    """`too_late` on a cancelled one whose order was already sent. That order, `orderId`, can still fill."""
    connectionId: int
    orderId: str | None
    """The order it has in the market: the latest one, when a holding is sold in parts."""
    orderStatus: OrderStatus | None
    approvalUrl: str | None
    doneAt: str | None
    """When it came to its end. None while anything can still happen."""
    asksOwner: bool
    clientId: str | None
    createdAt: str
    expiresAt: str


class PlacedConditional(TypedDict):
    conditional: Conditional
    repeated: bool
    """It was already there. With a client id it may have ended since, so look at its `status`."""

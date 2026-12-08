"""Requirement 3 — explicit page-size overflow handling.

The review's complaint: a contract must not decide a full-page condition from an
implicitly truncated prefix. ``contract.py`` therefore has no ``text[:MAX]``
slice. Instead:

* ``get_limits()`` publishes the explicit ``max_page_chars`` limit;
* a page whose normalized text is longer than that limit **reverts** with
  ``page_too_large`` *before* the LLM is called;
* a page at or below the limit is judged on its complete text.

The tests below use the real contract in the GenLayer direct VM, ask the
contract itself for the limit, and include the two edge cases the review called
out: the keyword appearing only *after* the limit and only *before* it.

Run: ``python3 -m pytest tests -v``
"""

import json
from pathlib import Path

import pytest

CONTRACT = str(Path(__file__).resolve().parent.parent / "contract.py")

URL = "https://example.com/quest"
KEYWORD = "AIRDROP"
EXPECTED_LIMIT = 12000


# --------------------------------------------------------------------------- #
# helpers
# --------------------------------------------------------------------------- #
def _page(total_len: int, *, keyword_at: str) -> str:
    """One-line page of exactly ``total_len`` characters with the keyword at an end.

    Single-line ASCII padding survives the contract's normalization (strip lines,
    drop empty lines, join with "\\n") unchanged, so ``len(page) == total_len``.
    """
    padding = total_len - len(KEYWORD)
    assert padding >= 0
    if keyword_at == "end":
        return "x" * padding + KEYWORD
    if keyword_at == "start":
        return KEYWORD + "x" * padding
    raise ValueError(keyword_at)


def _mock_page(direct_vm, body: str, *, answer: bool = True) -> None:
    direct_vm.clear_mocks()
    direct_vm.mock_web(
        r"example\.com/quest", {"method": "GET", "status": 200, "body": body}
    )
    direct_vm.mock_llm(
        r"(?i)airdrop",
        json.dumps({"matches": answer, "reason": "Mocked verdict."}),
    )


def _llm_was_called(direct_vm) -> bool:
    """True when any registered LLM mock matched a prompt (gltest records hits)."""
    return bool(getattr(direct_vm, "_llm_mocks_hit", set()))


# --------------------------------------------------------------------------- #
# the limit is explicit and discoverable on-chain
# --------------------------------------------------------------------------- #
def test_limit_is_published_by_the_contract(direct_vm, direct_deploy):
    contract = direct_deploy(CONTRACT)
    limits = contract.get_limits()

    assert limits["max_page_chars"] == EXPECTED_LIMIT
    assert limits["max_url_len"] > 0
    assert limits["max_keyword_len"] > 0
    assert limits["max_request_id_len"] > 0


# --------------------------------------------------------------------------- #
# at or below the limit: the whole page is judged
# --------------------------------------------------------------------------- #
def test_page_exactly_at_limit_is_judged(direct_vm, direct_deploy):
    """12000 characters is allowed; the keyword at the very end is still seen."""
    contract = direct_deploy(CONTRACT)
    limit = contract.get_limits()["max_page_chars"]
    _mock_page(direct_vm, _page(limit, keyword_at="end"), answer=True)

    assert contract.verify_url_keyword(URL, KEYWORD, "at-limit") is True

    record = json.loads(contract.get_request_result("at-limit"))
    assert record["matches"] is True
    assert record["page_chars"] == limit
    assert _llm_was_called(direct_vm) is True
    assert contract.get_stats() == {"verified_count": 1, "matched_count": 1}


def test_page_one_char_below_limit_with_keyword_at_end_is_judged(direct_vm, direct_deploy):
    contract = direct_deploy(CONTRACT)
    limit = contract.get_limits()["max_page_chars"]
    _mock_page(direct_vm, _page(limit - 1, keyword_at="end"), answer=True)

    assert contract.verify_url_keyword(URL, KEYWORD, "below-limit") is True
    record = json.loads(contract.get_request_result("below-limit"))
    assert record["page_chars"] == limit - 1


def test_page_below_limit_with_negative_verdict_is_recorded(direct_vm, direct_deploy):
    contract = direct_deploy(CONTRACT)
    limit = contract.get_limits()["max_page_chars"]
    _mock_page(direct_vm, _page(limit - 5, keyword_at="start"), answer=False)

    assert contract.verify_url_keyword(URL, KEYWORD, "below-limit-false") is False
    assert json.loads(contract.get_request_result("below-limit-false"))["matches"] is False


# --------------------------------------------------------------------------- #
# one character over the limit: explicit revert, never a truncated verdict
# --------------------------------------------------------------------------- #
def test_page_one_char_over_limit_with_keyword_after_the_limit_reverts(direct_vm, direct_deploy):
    """The keyword sits at the end, past the limit: must not be judged false."""
    contract = direct_deploy(CONTRACT)
    limit = contract.get_limits()["max_page_chars"]
    body = _page(limit + 1, keyword_at="end")
    _mock_page(direct_vm, body, answer=True)

    with direct_vm.expect_revert("page_too_large"):
        contract.verify_url_keyword(URL, KEYWORD, "over-limit-after")

    assert contract.get_request_result("over-limit-after") == ""
    assert contract.get_stats() == {"verified_count": 0, "matched_count": 0}
    assert _llm_was_called(direct_vm) is False


def test_page_one_char_over_limit_with_keyword_before_the_limit_reverts(direct_vm, direct_deploy):
    """The keyword sits inside a prefix: a truncated slice would wrongly say true."""
    contract = direct_deploy(CONTRACT)
    limit = contract.get_limits()["max_page_chars"]
    body = _page(limit + 1, keyword_at="start")
    _mock_page(direct_vm, body, answer=True)  # would be `True` if truncation happened

    with direct_vm.expect_revert("page_too_large"):
        contract.verify_url_keyword(URL, KEYWORD, "over-limit-before")

    assert contract.get_request_result("over-limit-before") == ""
    assert contract.get_stats() == {"verified_count": 0, "matched_count": 0}
    assert _llm_was_called(direct_vm) is False


def test_revert_names_the_actual_and_allowed_sizes(direct_vm, direct_deploy):
    contract = direct_deploy(CONTRACT)
    limit = contract.get_limits()["max_page_chars"]
    _mock_page(direct_vm, _page(limit + 250, keyword_at="end"), answer=True)

    with pytest.raises(Exception) as failure:
        contract.verify_url_keyword(URL, KEYWORD, "over-limit-message")
    message = str(failure.value)

    assert "page_too_large" in message
    assert str(limit + 250) in message  # actual page size
    assert str(limit) in message  # the limit that was enforced


def test_much_larger_page_also_reverts(direct_vm, direct_deploy):
    contract = direct_deploy(CONTRACT)
    limit = contract.get_limits()["max_page_chars"]
    _mock_page(direct_vm, _page(limit * 2, keyword_at="start"), answer=True)

    with direct_vm.expect_revert("page_too_large"):
        contract.verify_url_keyword(URL, KEYWORD, "double-limit")
    assert _llm_was_called(direct_vm) is False


def test_oversized_page_does_not_touch_existing_records(direct_vm, direct_deploy):
    """A rejected oversized request leaves earlier verdicts and counters intact."""
    contract = direct_deploy(CONTRACT)
    limit = contract.get_limits()["max_page_chars"]

    _mock_page(direct_vm, _page(limit, keyword_at="end"), answer=True)
    assert contract.verify_url_keyword(URL, KEYWORD, "good-before") is True
    good_record = contract.get_request_result("good-before")

    _mock_page(direct_vm, _page(limit + 1, keyword_at="start"), answer=True)
    with direct_vm.expect_revert("page_too_large"):
        contract.verify_url_keyword(URL, KEYWORD, "too-big-after")

    assert contract.get_request_result("good-before") == good_record
    assert contract.get_request_result("too-big-after") == ""
    assert contract.get_stats() == {"verified_count": 1, "matched_count": 1}

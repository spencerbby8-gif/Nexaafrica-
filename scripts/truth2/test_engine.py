"""Policy unit tests, NOT live cohort evidence."""

from unittest import TestCase
from engine import screen, overlap


class Screening(TestCase):
    def test_untrusted(self):
        for text in [
            "South Africa",
            "Worldwide",
            "EMEA",
            "Kenya, Egypt",
            "Experience selling in South Africa",
            "We are not hiring in Kenya.",
            "Work remotely from Ghana. However, we cannot hire in Ghana.",
        ]:
            self.assertFalse(screen(text, True, "")[0].startswith("explicit:"))
        self.assertFalse(
            screen("Work remotely from Ghana.", False, "Ghana")[0].startswith(
                "explicit:"
            )
        )

    def test_conditions(self):
        decision, signals = screen(
            "Must reside in and be legally authorized to work in Canada. Pacific Time hours.",
            False,
            "Worldwide",
        )
        self.assertEqual(decision, "conflict")
        self.assertEqual(set(signals), {"hours", "authorization", "residence"})

    def test_country(self):
        decision, signals = screen(
            "Work remotely from South Africa, regular U.S. Eastern Time hours.",
            True,
            "South Africa",
        )
        self.assertEqual(decision, "explicit: South Africa")
        self.assertIn("hours", signals)
        self.assertIn("exclusion", screen("We cannot hire in Ghana.", True, "")[1])

    def test_description(self):
        self.assertFalse(overlap("Sales manager", "Sales manager"))

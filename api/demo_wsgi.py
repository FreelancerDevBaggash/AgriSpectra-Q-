#!/usr/bin/env python3
"""WSGI entry point for demo API with Gunicorn"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from demo_api import app

if __name__ == "__main__":
    app.run()
